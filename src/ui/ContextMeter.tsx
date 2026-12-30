import { useRef } from "react";
import type { AutoCompactOverride } from "../bridge/types";
import type { ContextUsage, TokenSpeedStats } from "../chat/types";
import { formatSeconds, formatTokens } from "../format";
import { msg, useUiLanguage } from "../locale";

export const CONTEXT_METER_TICK_COUNT = 48;
export const CONTEXT_FONT_STYLE = { fontFamily: "Geist, var(--font-sans)" } as const;

export interface ContextSegment {
  id: string;
  label: string;
  tokens: number;
  color: string;
  kind: "used" | "available" | "overflow";
}

export interface ContextMeterModel {
  hasReport: boolean;
  usedTokens: number;
  contextLimit: number | null;
  overTokens: number;
  isOverLimit: boolean;
  pctValue: string | null;
  autoCompactTokens: number | null;
  autoCompactRatio: number | null;
  usedSegments: ContextSegment[];
  tailSegment: ContextSegment | null;
}

export interface MeterTick {
  index: number;
  segmentId: string | null;
  color: string;
}

const TRANSITION = "motion-safe:transition-[opacity,stroke,stroke-width] motion-safe:duration-150 motion-reduce:transition-none";
const COLOR_PRIMARY = "#688dff";
const COLOR_SECONDARY = "#3ec8ab";
const COLOR_IDLE_TICK = "color-mix(in srgb, var(--ink) 14%, transparent)";
const COLOR_IDLE_TICK_ACTIVE = "color-mix(in srgb, var(--ink) 45%, transparent)";

function nonNeg(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function posLimit(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Single source of truth for percentage text (without `%`) across tooltip, toolbar, and ring center. */
export function formatPctValue(tokens: number, limit: number | null, isTotal = false): string | null {
  if (limit == null || limit <= 0) return null;
  const safe = nonNeg(tokens);
  if (safe === 0) return "0";
  const raw = (safe / limit) * 100;
  if (raw < 0.5) return "<1";
  let rounded = Math.round(raw);
  if (isTotal) {
    if (safe < limit && rounded >= 100) rounded = 99;
    if (safe > limit && rounded <= 100) rounded = 101;
  }
  return String(rounded);
}

export function resolveAcpAutoCompactWindow(params: {
  contextUsage?: ContextUsage;
  autoCompactOverride?: AutoCompactOverride | null;
  contextLimit: number | null;
}): number | null {
  const { contextUsage, autoCompactOverride, contextLimit } = params;
  if (autoCompactOverride && Number.isFinite(autoCompactOverride.value) && autoCompactOverride.value > 0) {
    if (autoCompactOverride.kind === "percent") {
      if (contextLimit == null || contextLimit <= 0 || autoCompactOverride.value > 100) return null;
      const resolved = Math.round((contextLimit * autoCompactOverride.value) / 100);
      return resolved > 0 ? Math.min(contextLimit, resolved) : null;
    }
    const tokens = Math.round(autoCompactOverride.value);
    if (tokens <= 0) return null;
    return contextLimit != null && contextLimit > 0 ? Math.min(contextLimit, tokens) : tokens;
  }
  const reported = posLimit(contextUsage?.autoCompactWindow);
  if (reported == null) return null;
  return contextLimit != null && contextLimit > 0 ? Math.min(contextLimit, reported) : reported;
}

export function buildContextMeterModel(params: {
  contextUsage?: ContextUsage;
  isAcp: boolean;
  profileContextWindow?: number | null;
  profileAutoCompactWindow?: number | null;
  acpAutoCompactOverride?: AutoCompactOverride | null;
}): ContextMeterModel {
  const { contextUsage, isAcp, profileContextWindow, profileAutoCompactWindow, acpAutoCompactOverride } = params;
  if (!contextUsage) {
    return {
      hasReport: false,
      usedTokens: 0,
      contextLimit: null,
      overTokens: 0,
      isOverLimit: false,
      pctValue: null,
      autoCompactTokens: null,
      autoCompactRatio: null,
      usedSegments: [],
      tailSegment: null,
    };
  }

  const cacheTokens = nonNeg(contextUsage.cacheReadTokens) + nonNeg(contextUsage.cacheCreationTokens);
  const ioTokens = nonNeg(contextUsage.inputTokens) + nonNeg(contextUsage.outputTokens);
  const usedTokens = cacheTokens + ioTokens;
  const contextLimit = isAcp
    ? posLimit(contextUsage.contextWindow)
    : (posLimit(profileContextWindow) ?? posLimit(contextUsage.contextWindow));
  const overTokens = contextLimit != null && usedTokens > contextLimit ? usedTokens - contextLimit : 0;
  const isOverLimit = overTokens > 0;
  const autoCompactTokens = isAcp
    ? resolveAcpAutoCompactWindow({
        contextUsage,
        autoCompactOverride: acpAutoCompactOverride,
        contextLimit,
      })
    : posLimit(profileAutoCompactWindow);

  const usedSegments: ContextSegment[] = isAcp
    ? [{ id: "used", label: msg("已用"), tokens: usedTokens, color: COLOR_PRIMARY, kind: "used" }]
    : [
        { id: "instructions", label: msg("指令与缓存"), tokens: cacheTokens, color: COLOR_PRIMARY, kind: "used" },
        { id: "conversation", label: msg("对话与输出"), tokens: ioTokens, color: COLOR_SECONDARY, kind: "used" },
      ];

  const tailSegment: ContextSegment | null =
    contextLimit == null
      ? null
      : isOverLimit
        ? { id: "overflow", label: msg("超出上限"), tokens: overTokens, color: "var(--danger)", kind: "overflow" }
        : { id: "available", label: msg("剩余可用"), tokens: Math.max(0, contextLimit - usedTokens), color: COLOR_IDLE_TICK, kind: "available" };

  return {
    hasReport: true,
    usedTokens,
    contextLimit,
    overTokens,
    isOverLimit,
    pctValue: formatPctValue(usedTokens, contextLimit, true),
    autoCompactTokens,
    autoCompactRatio:
      autoCompactTokens != null && contextLimit != null ? Math.min(1, autoCompactTokens / contextLimit) : null,
    usedSegments,
    tailSegment,
  };
}

/** Allocate radial ticks across at most 2 used segments by each segment's share of total used tokens. */
export function allocateMeterTicks(
  usedSegments: ReadonlyArray<Pick<ContextSegment, "id" | "tokens" | "color">>,
  limit: number | null,
  totalTicks = CONTEXT_METER_TICK_COUNT,
): MeterTick[] {
  const count = Math.max(1, Math.floor(totalTicks));
  const emptyFrom = (start: number): MeterTick[] =>
    Array.from({ length: Math.max(0, count - start) }, (_, i) => ({
      index: start + i,
      segmentId: null,
      color: COLOR_IDLE_TICK,
    }));

  if (limit == null || limit <= 0) return emptyFrom(0);
  const nonZero = usedSegments.map((s) => ({ ...s, tokens: nonNeg(s.tokens) })).filter((s) => s.tokens > 0);
  const usedTotal = nonZero.reduce((sum, s) => sum + s.tokens, 0);
  if (usedTotal <= 0) return emptyFrom(0);

  const usedTicks =
    usedTotal >= limit ? count : Math.min(count, Math.max(1, Math.round((usedTotal / limit) * count)));
  const ticks: MeterTick[] = [];

  if (nonZero.length === 1) {
    for (let i = 0; i < usedTicks; i++) ticks.push({ index: i, segmentId: nonZero[0].id, color: nonZero[0].color });
  } else {
    const [first, second] = nonZero;
    const firstTicks =
      usedTicks === 1
        ? (first.tokens >= second.tokens ? 1 : 0)
        : Math.min(usedTicks - 1, Math.max(1, Math.round((first.tokens / usedTotal) * usedTicks)));
    for (let i = 0; i < firstTicks; i++) ticks.push({ index: ticks.length, segmentId: first.id, color: first.color });
    for (let i = 0; i < usedTicks - firstTicks; i++) ticks.push({ index: ticks.length, segmentId: second.id, color: second.color });
  }

  return [...ticks, ...emptyFrom(ticks.length)];
}

export function shouldApplyKeyboardFocus(
  target: { matches?: (selector: string) => boolean } | null | undefined,
  pointerActive: boolean,
): boolean {
  if (pointerActive) return false;
  if (typeof target?.matches === "function") {
    try { return target.matches(":focus-visible"); } catch { return true; }
  }
  return true;
}

function tickPoint(cx: number, cy: number, radius: number, angleDeg: number): [number, number] {
  const rad = (angleDeg * Math.PI) / 180;
  return [Math.round((cx + Math.cos(rad) * radius) * 100) / 100, Math.round((cy + Math.sin(rad) * radius) * 100) / 100];
}

function describeArc(cx: number, cy: number, radius: number, ratio: number): string {
  const clamped = Math.min(0.9999, Math.max(0.02, ratio));
  const [sx, sy] = tickPoint(cx, cy, radius, -90);
  const [ex, ey] = tickPoint(cx, cy, radius, -90 + clamped * 360);
  return `M ${sx} ${sy} A ${radius} ${radius} 0 ${clamped > 0.5 ? 1 : 0} 1 ${ex} ${ey}`;
}

function RadialTickRing({
  ticks,
  size,
  viewBoxSize,
  rInner,
  rOuter,
  rOuterActive = rOuter,
  strokeWidth,
  strokeWidthActive = strokeWidth,
  activeId = null,
  hasLimit = true,
  isOverLimit = false,
  dangerFilled = false,
  overflowRatio = 0,
  rOverflow = 0,
  autoCompactRatio = null,
  autoCompactTokens = null,
}: {
  ticks: MeterTick[];
  size: number;
  viewBoxSize: number;
  rInner: number;
  rOuter: number;
  rOuterActive?: number;
  strokeWidth: number;
  strokeWidthActive?: number;
  activeId?: string | null;
  hasLimit?: boolean;
  isOverLimit?: boolean;
  dangerFilled?: boolean;
  overflowRatio?: number;
  rOverflow?: number;
  autoCompactRatio?: number | null;
  autoCompactTokens?: number | null;
}) {
  const c = viewBoxSize / 2;
  const stepDeg = 360 / ticks.length;
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${viewBoxSize} ${viewBoxSize}`}
      aria-hidden="true"
      className="block shrink-0 overflow-visible"
    >
      {overflowRatio > 0 && rOverflow > 0 && (
        overflowRatio >= 0.999 ? (
          <circle
            cx={c} cy={c} r={rOverflow} fill="none" stroke="var(--danger)"
            strokeWidth={activeId === "overflow" ? 2.4 : 1.6}
            opacity={activeId != null && activeId !== "overflow" ? 0.3 : 0.95}
            className={TRANSITION}
          />
        ) : (
          <path
            d={describeArc(c, c, rOverflow, overflowRatio)} fill="none" stroke="var(--danger)"
            strokeWidth={activeId === "overflow" ? 2.4 : 1.6} strokeLinecap="round"
            opacity={activeId != null && activeId !== "overflow" ? 0.3 : 0.95}
            className={TRANSITION}
          />
        )
      )}

      {ticks.map((tick) => {
        const angle = -90 + tick.index * stepDeg;
        const filled = tick.segmentId != null;
        const isHighlighted =
          activeId != null &&
          (activeId === "available"
            ? !filled && hasLimit && !isOverLimit
            : activeId === "overflow"
              ? false
              : filled && tick.segmentId === activeId);
        const isDimmed = activeId != null && !isHighlighted;
        const [x1, y1] = tickPoint(c, c, rInner, angle);
        const [x2, y2] = tickPoint(c, c, isHighlighted ? rOuterActive : rOuter, angle);
        return (
          <line
            key={tick.index}
            x1={x1} y1={y1} x2={x2} y2={y2}
            stroke={
              filled
                ? dangerFilled ? "var(--danger)" : tick.color
                : isHighlighted ? COLOR_IDLE_TICK_ACTIVE : COLOR_IDLE_TICK
            }
            strokeWidth={isHighlighted ? strokeWidthActive : strokeWidth}
            strokeLinecap="round"
            opacity={filled ? (isDimmed ? 0.18 : 1) : isDimmed ? 0.35 : 1}
            className={TRANSITION}
          />
        );
      })}

      {autoCompactRatio != null && autoCompactTokens != null && (() => {
        const angle = -90 + autoCompactRatio * 360;
        const [mx1, my1] = tickPoint(c, c, rInner - 2.4, angle);
        const [mx2, my2] = tickPoint(c, c, rOuter + 2.5, angle);
        return (
          <g>
            <title>{msg("达到 {tokens} tokens 时自动压缩", { tokens: formatTokens(autoCompactTokens) })}</title>
            <line x1={mx1} y1={my1} x2={mx2} y2={my2} stroke="var(--ink)" strokeWidth="1.5" strokeLinecap="round" opacity={0.78} />
          </g>
        );
      })()}
    </svg>
  );
}

export function MiniContextRing({ model }: { model: ContextMeterModel }) {
  const ticks = allocateMeterTicks(model.usedSegments, model.contextLimit, CONTEXT_METER_TICK_COUNT);
  return (
    <RadialTickRing
      ticks={ticks}
      size={18}
      viewBoxSize={80}
      rInner={26}
      rOuter={37}
      strokeWidth={2.875}
      hasLimit={model.contextLimit != null}
      isOverLimit={model.isOverLimit}
      dangerFilled={model.isOverLimit}
    />
  );
}

/** Format tokens-per-second concisely with stable precision. */
export function formatTps(tps: number): string {
  if (!Number.isFinite(tps) || tps <= 0) return "0.0";
  return tps >= 1000 ? Math.round(tps).toString() : tps.toFixed(1);
}

export function buildTokenSpeedTooltip(speed: TokenSpeedStats): string {
  const latest = msg("最近生成：{tps} tok/s（{tokens} tokens / {duration}）", {
    tps: formatTps(speed.lastTps),
    tokens: formatTokens(speed.lastOutputTokens),
    duration: formatSeconds(speed.lastDurationMs),
  });
  if (speed.samples <= 1 || speed.totalDurationMs <= 0) return latest;
  const avgTps = (speed.totalOutputTokens * 1000) / speed.totalDurationMs;
  const average = msg("会话均速：{tps} tok/s（累计 {tokens} tokens / {duration}）", {
    tps: formatTps(avgTps),
    tokens: formatTokens(speed.totalOutputTokens),
    duration: formatSeconds(speed.totalDurationMs),
  });
  return `${latest}\n${average}`;
}

export function TokenSpeedPill({ speed }: { speed: TokenSpeedStats }) {
  const tip = buildTokenSpeedTooltip(speed);
  return (
    <span
      title={tip}
      aria-label={tip.replace(/\n/g, " · ")}
      data-testid="context-token-speed"
      className="context-meter-pill inline-flex w-fit max-w-full cursor-default items-center gap-1 rounded-full bg-surface px-2 py-[2px] text-[11px] leading-[16px] tracking-[-0.01em] tabular-nums [[data-theme='dark']_&]:bg-[#101012]"
    >
      <svg
        width="10"
        height="10"
        viewBox="0 0 12 12"
        aria-hidden="true"
        className="shrink-0"
        style={{ color: COLOR_SECONDARY }}
      >
        <path d="M6.8 1L2.2 6.8h3.3L4.9 11l4.9-6H6.5L6.8 1z" fill="currentColor" />
      </svg>
      <span className="font-semibold text-ink/90">{formatTps(speed.lastTps)}</span>
      <span className="font-normal text-muted">tok/s</span>
    </span>
  );
}

export function ContextMeter({
  model,
  tokenSpeed,
  compact,
  canCompact,
  onCompact,
  lockedId,
  hoveredId,
  focusedId,
  onLockToggle,
  onHoverChange,
  onFocusChange,
}: {
  model: ContextMeterModel;
  tokenSpeed?: TokenSpeedStats;
  compact: boolean;
  canCompact: boolean;
  onCompact: () => void;
  lockedId: string | null;
  hoveredId: string | null;
  focusedId: string | null;
  onLockToggle: (id: string) => void;
  onHoverChange: (id: string | null) => void;
  onFocusChange: (id: string | null) => void;
}) {
  const pointerDownRef = useRef(false);
  const lang = useUiLanguage();
  const isZh = lang === "zh-CN";
  const allSegments = model.tailSegment ? [...model.usedSegments, model.tailSegment] : model.usedSegments;
  const activeId = hoveredId ?? focusedId ?? lockedId;
  const activeSeg = activeId ? (allSegments.find((s) => s.id === activeId) ?? null) : null;
  const ticks = allocateMeterTicks(model.usedSegments, model.contextLimit, CONTEXT_METER_TICK_COUNT);

  const ringSize = compact ? 60 : 68;
  const activePct = activeSeg ? formatPctValue(activeSeg.tokens, model.contextLimit, false) : model.pctValue;
  const centerValue = activePct == null ? "—" : activeSeg?.kind === "overflow" ? `+${activePct}%` : `${activePct}%`;
  const centerDanger = activeSeg?.kind === "overflow" || (!activeSeg && model.isOverLimit);
  const overflowRatio =
    model.isOverLimit && model.contextLimit != null ? Math.min(1, model.overTokens / model.contextLimit) : 0;

  const renderRow = (seg: ContextSegment) => {
    const isLocked = lockedId === seg.id;
    const isActive = activeId === seg.id;
    const isTail = seg.kind !== "used";
    const barPct = !isTail && model.contextLimit != null ? Math.min(100, (seg.tokens / model.contextLimit) * 100) : null;
    const tone = seg.kind === "overflow" ? "font-medium text-danger" : seg.kind === "available" ? "text-muted" : "text-ink/90";
    const valueText = isTail
      ? seg.kind === "overflow"
        ? `+${formatTokens(seg.tokens)} tokens`
        : `${formatTokens(seg.tokens)} tokens`
      : formatTokens(seg.tokens);

    return (
      <button
        key={seg.id}
        type="button"
        aria-pressed={isLocked}
        data-category={seg.id}
        onPointerDown={() => { pointerDownRef.current = true; onFocusChange(null); }}
        onClick={() => { pointerDownRef.current = false; onLockToggle(seg.id); }}
        onMouseEnter={() => onHoverChange(seg.id)}
        onMouseLeave={() => onHoverChange(null)}
        onFocus={(e) => {
          const fromPointer = pointerDownRef.current;
          pointerDownRef.current = false;
          if (shouldApplyKeyboardFocus(e.currentTarget, fromPointer)) onFocusChange(seg.id);
        }}
        onBlur={() => onFocusChange(null)}
        className={`flex w-full items-center rounded-[11px] text-left outline-none focus-visible:ring-1 focus-visible:ring-line-strong motion-safe:transition-[background-color,opacity] motion-safe:duration-150 motion-reduce:transition-none ${
          isTail
            ? compact ? "h-[30px] px-2" : "h-[34px] px-[10px]"
            : compact ? "h-[32px] px-2" : "h-[38px] px-[10px]"
        } ${isLocked ? "bg-active" : isActive ? "bg-hover" : "hover:bg-hover"} ${
          activeId != null && !isActive ? "opacity-55" : "opacity-100"
        }`}
      >
        {!isTail && (
          <span
            aria-hidden="true"
            className={`mr-2 h-[9px] w-[9px] shrink-0 rounded-[2.5px] motion-safe:transition-transform motion-safe:duration-150 motion-reduce:transition-none ${
              isActive ? "scale-115" : "scale-100"
            }`}
            style={{ backgroundColor: seg.color }}
          />
        )}
        <span
          className={`min-w-0 flex-1 truncate text-[13px] leading-snug ${
            isZh ? "tracking-[0.02em]" : "tracking-[-0.005em]"
          } ${tone}`}
        >
          {seg.label}
        </span>
        {barPct != null && (
          <span
            aria-hidden="true"
            className={`${compact ? "ml-1.5 mr-2 w-[30px]" : "ml-2 mr-[10px] w-[66px]"} h-[5px] shrink-0 overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--ink)_9%,transparent)]`}
          >
            <span
              className="block h-full rounded-full motion-safe:transition-[width] motion-safe:duration-150 motion-reduce:transition-none"
              style={{ width: `${barPct > 0 ? Math.max(6, barPct) : 0}%`, backgroundColor: seg.color }}
            />
          </span>
        )}
        <span
          className={`${isTail ? "ml-2" : compact ? "min-w-[50px]" : "min-w-[56px]"} shrink-0 whitespace-nowrap text-right text-[12px] font-medium tabular-nums ${tone}`}
        >
          {valueText}
        </span>
      </button>
    );
  };

  return (
    <div style={CONTEXT_FONT_STYLE}>
      {/* Top row (~91px): 68px 48-tick radial ring + 12px gap + title & usage + optional compact */}
      <div className={`flex items-center ${compact ? "gap-2.5 px-2.5 pt-2.5 pb-2.5" : "gap-3 px-3 pt-3 pb-[11px]"}`}>
        <div className="relative shrink-0" style={{ width: `${ringSize}px`, height: `${ringSize}px` }}>
          <RadialTickRing
            ticks={ticks}
            size={ringSize}
            viewBoxSize={88}
            rInner={30.8}
            rOuter={40.7}
            rOuterActive={42}
            strokeWidth={3.16}
            strokeWidthActive={3.45}
            activeId={activeId}
            hasLimit={model.contextLimit != null}
            isOverLimit={model.isOverLimit}
            overflowRatio={overflowRatio}
            rOverflow={44.2}
            autoCompactRatio={model.autoCompactRatio}
            autoCompactTokens={model.autoCompactTokens}
          />

          <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-center">
            <span
              className={`text-[13px] font-semibold leading-none tracking-[-0.03em] tabular-nums motion-safe:transition-colors motion-safe:duration-150 motion-reduce:transition-none ${
                centerDanger ? "text-danger" : activeSeg?.kind === "available" ? "text-muted" : "text-ink"
              }`}
            >
              {centerValue}
            </span>
          </div>
        </div>

        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span
              className={`min-w-0 truncate leading-[22px] text-ink ${
                isZh
                  ? "text-[15.5px] font-medium tracking-[0.065em]"
                  : "text-[15px] font-semibold tracking-[-0.02em]"
              }`}
            >
              {msg("上下文窗口")}
            </span>
            {canCompact && (
              <button
                type="button"
                onClick={onCompact}
                className="shrink-0 whitespace-nowrap rounded-[7px] px-1.5 py-0.5 text-[11.5px] font-medium text-blue transition-colors hover:bg-blue-soft"
              >
                {msg("压缩上下文")}
              </button>
            )}
          </div>

          <div
            className={`break-words text-[12px] font-normal leading-[18px] tracking-[0.01em] tabular-nums ${
              model.isOverLimit ? "text-danger" : "text-muted"
            }`}
          >
            {model.contextLimit != null
              ? msg("{used} / {limit} tokens", { used: formatTokens(model.usedTokens), limit: formatTokens(model.contextLimit) })
              : `${formatTokens(model.usedTokens)} tokens · ${msg("上限未报告")}`}
          </div>

          {tokenSpeed && <TokenSpeedPill speed={tokenSpeed} />}

          {model.autoCompactTokens != null && (
            <div className="flex items-center gap-1.5 text-[11px] leading-snug text-subtle">
              <span className="inline-block h-2.5 w-[1.5px] shrink-0 rounded-full bg-ink/70" aria-hidden="true" />
              <span className="min-w-0">{msg("达到 {tokens} tokens 时自动压缩", { tokens: formatTokens(model.autoCompactTokens) })}</span>
            </div>
          )}
        </div>
      </div>

      {/* Nested rounded card (6px outer inset, 16px radius, 15px visual horizontal padding, no divider) */}
      <div
        className={`context-meter-well mx-[6px] mb-[6px] rounded-[16px] bg-surface [[data-theme="dark"]_&]:bg-[#101012] ${
          compact ? "px-1 pt-1 pb-1.5" : "px-[5px] pt-[5px] pb-[7px]"
        }`}
      >
        <div>{model.usedSegments.map(renderRow)}</div>
        {model.tailSegment && <div className="mt-0.5">{renderRow(model.tailSegment)}</div>}
      </div>
    </div>
  );
}
