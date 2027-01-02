import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { SelectionThumb } from "./SelectionMotion";
import { msg } from "../locale";
import { isImeComposing } from "./ime";
import { IconChevronRight, IconList, IconSliders } from "./Icons";
import { ModelEffortList, type ModelEffortOption } from "./ModelEffortList";

export type EffortParticleOption = ModelEffortOption;

export interface EffortParticleSliderProps {
  options: EffortParticleOption[];
  value?: string;
  onChange: (value: string) => void;
  onDismiss?: () => void;
  compact?: boolean;
  onReset?: () => void;
  resetDisabled?: boolean;
  label?: string;
  subtitle?: string;
  onSubtitleClick?: () => void;
  showFastToggle?: boolean;
  fastActive?: boolean;
  onToggleFast?: () => void;
  disabled?: boolean;
  className?: string;
}

export const EFFORT_TRACK_HEIGHT = 20;
export const EFFORT_THUMB_SIZE = 16;
export const EFFORT_TRACK_INSET = EFFORT_TRACK_HEIGHT / 2;

export function clampStopIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  if (!Number.isFinite(index)) return 0;
  return Math.max(0, Math.min(count - 1, Math.round(index)));
}

export function resolveEffortIndex(
  options: readonly Pick<EffortParticleOption, "value">[],
  value: string | undefined,
): number {
  return options.findIndex((option) => option.value === value);
}

export function snapPointerToStopIndex(params: {
  clientX: number;
  rectLeft: number;
  rectWidth: number;
  optionCount: number;
  trackInset?: number;
}): number {
  const { clientX, rectLeft, rectWidth, optionCount, trackInset = EFFORT_TRACK_INSET } = params;
  if (optionCount <= 1 || !Number.isFinite(rectWidth) || rectWidth <= 0) return 0;
  const usable = rectWidth - trackInset * 2;
  const rawRatio = usable > 0
    ? (clientX - rectLeft - trackInset) / usable
    : (clientX - rectLeft) / rectWidth;
  const clamped = Math.max(0, Math.min(1, Number.isFinite(rawRatio) ? rawRatio : 0));
  return Math.round(clamped * (optionCount - 1));
}

export function stepEffortStopIndex(
  currentIndex: number,
  key: string,
  optionCount: number,
): number | null {
  if (optionCount <= 0) return null;
  const current = clampStopIndex(currentIndex, optionCount);
  switch (key) {
    case "ArrowRight":
    case "ArrowUp":
    case "PageUp":
      return Math.min(optionCount - 1, current + 1);
    case "ArrowLeft":
    case "ArrowDown":
    case "PageDown":
      return Math.max(0, current - 1);
    case "Home":
      return 0;
    case "End":
      return optionCount - 1;
    default:
      return null;
  }
}

export function computeEffortEnergy(
  index: number,
  optionCount: number,
  value?: string,
): number {
  const normalizedValue = value?.trim().toLowerCase() ?? "";
  if (normalizedValue === "" || normalizedValue === "default") {
    return 0.14;
  }
  const ratio = optionCount <= 1
    ? 0.75
    : Math.max(0, Math.min(1, clampStopIndex(index, optionCount) / (optionCount - 1)));
  let energy = 0.26 + ratio * 0.74;
  if (normalizedValue === "high") energy = Math.max(energy, 0.75);
  if (normalizedValue === "xhigh") energy = Math.max(energy, 0.88);
  if (normalizedValue === "max" || normalizedValue === "ultra") energy = Math.max(energy, 0.96);
  return Math.max(0, Math.min(1, energy));
}

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

interface ParticleSeed {
  u: number;
  yNorm: number;
  size: number;
  baseAlpha: number;
  twinkleSpeed: number;
  phase: number;
  speedMul: number;
  bobAmp: number;
  bobSpeed: number;
  tint: "white" | "cyan" | "lavender";
}

function createParticlePool(count = 40): ParticleSeed[] {
  let seed = 0x5f3759df;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };
  const pool: ParticleSeed[] = [];
  for (let i = 0; i < count; i += 1) {
    const rTint = nextRand();
    pool.push({
      u: (i + nextRand() * 0.85) / count,
      yNorm: 0.16 + nextRand() * 0.68,
      size: 0.7 + nextRand() * 1.25,
      baseAlpha: 0.34 + nextRand() * 0.6,
      twinkleSpeed: 1.4 + nextRand() * 2.8,
      phase: nextRand() * Math.PI * 2,
      speedMul: 0.65 + nextRand() * 0.85,
      bobAmp: 0.5 + nextRand() * 1.4,
      bobSpeed: 0.8 + nextRand() * 1.5,
      tint: rTint > 0.78 ? "lavender" : rTint > 0.56 ? "cyan" : "white",
    });
  }
  return pool;
}

const PARTICLE_POOL = createParticlePool(40);

function clipCapsule(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
): void {
  const w = Math.max(0, width);
  const h = Math.max(0, height);
  const r = Math.min(w / 2, h / 2);
  ctx.beginPath();
  if (w <= 0 || h <= 0) return;
  ctx.moveTo(r, 0);
  ctx.lineTo(w - r, 0);
  ctx.arc(w - r, r, r, -Math.PI / 2, Math.PI / 2);
  ctx.lineTo(r, h);
  ctx.arc(r, r, r, Math.PI / 2, (Math.PI * 3) / 2);
  ctx.closePath();
  ctx.clip();
}

function particleRgb(tint: ParticleSeed["tint"]): string {
  if (tint === "cyan") return "186, 230, 253";
  if (tint === "lavender") return "233, 213, 255";
  return "255, 255, 255";
}

function drawParticleFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  fillWidth: number,
  energy: number,
  elapsedSec: number,
): void {
  ctx.clearRect(0, 0, width, height);
  if (width <= 0 || height <= 0 || fillWidth <= 0) return;

  ctx.save();
  clipCapsule(ctx, fillWidth, height);

  // Subtle aurora halo near the leading thumb side of the beam
  const thumbCenterX = Math.max(height / 2, fillWidth - height / 2);
  const haloRadius = Math.max(24, height * (0.95 + energy * 0.6));
  const halo = ctx.createRadialGradient(
    thumbCenterX,
    height / 2,
    2,
    thumbCenterX,
    height / 2,
    haloRadius,
  );
  halo.addColorStop(0, `rgba(216, 180, 254, ${(0.18 + energy * 0.28).toFixed(3)})`);
  halo.addColorStop(0.55, `rgba(129, 140, 248, ${(0.08 + energy * 0.14).toFixed(3)})`);
  halo.addColorStop(1, "rgba(99, 102, 241, 0)");
  ctx.fillStyle = halo;
  ctx.fillRect(0, 0, fillWidth, height);

  const activeCount = Math.round(5 + energy * 18);
  const span = Math.max(10, fillWidth - 14);
  const driftPxPerSec = 5 + energy * 24;
  const coordinates: Array<{ x: number; y: number; alpha: number }> = [];

  for (let i = 0; i < activeCount; i += 1) {
    const p = PARTICLE_POOL[i];
    if (!p) break;
    const travel = (elapsedSec * driftPxPerSec * p.speedMul) / span;
    const u = (p.u + travel) % 1;
    const x = 6 + u * span;
    const y = p.yNorm * height + Math.sin(elapsedSec * p.bobSpeed + p.phase) * p.bobAmp;

    // Fade smoothly near capsule entry and under the thumb cap
    const leftFade = Math.min(1, u / 0.1);
    const rightFade = Math.min(1, (1 - u) / 0.14);
    const twinkle = 0.56 + 0.44 * Math.sin(elapsedSec * p.twinkleSpeed + p.phase);
    const alpha = p.baseAlpha * twinkle * leftFade * rightFade * (0.35 + energy * 0.35);

    if (alpha <= 0.03) continue;
    const rgb = particleRgb(p.tint);

    if (p.size > 1.2 && energy > 0.35) {
      ctx.fillStyle = `rgba(${rgb}, ${(alpha * 0.26).toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(x, y, p.size * 2.3, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.fillStyle = `rgba(${rgb}, ${Math.min(0.96, alpha).toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(x, y, p.size, 0, Math.PI * 2);
    ctx.fill();

    if (i < 18) {
      coordinates.push({ x, y, alpha });
    }
  }

  // Ultra-subtle quantum micro-links at higher reasoning tiers
  if (energy >= 0.7 && coordinates.length > 1) {
    const maxDistSq = 22 * 22;
    ctx.lineWidth = 0.65;
    for (let i = 0; i < coordinates.length; i += 1) {
      const a = coordinates[i];
      for (let j = i + 1; j < coordinates.length; j += 1) {
        const b = coordinates[j];
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const distSq = dx * dx + dy * dy;
        if (distSq > maxDistSq) continue;
        const proximity = 1 - Math.sqrt(distSq) / 22;
        const lineAlpha = proximity * Math.min(a.alpha, b.alpha) * 0.22 * energy;
        if (lineAlpha <= 0.015) continue;
        ctx.strokeStyle = `rgba(224, 231, 255, ${lineAlpha.toFixed(3)})`;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }
    }
  }

  ctx.restore();
}

export function EffortBoltIcon({
  size = 15,
  filled = false,
  className,
}: {
  size?: number;
  filled?: boolean;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : "shrink-0"}
    >
      <path d="M13 2 4.5 13.5H12l-1 8.5 8.5-11.5H12Z" />
    </svg>
  );
}

function EffortResetIcon({
  size = 14.5,
  className,
}: {
  size?: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `shrink-0 ${className}` : "shrink-0"}
    >
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
    </svg>
  );
}

const MODE_KEY = "helm.effortPicker.mode";
const modes = [
  { value: "slider", Icon: IconSliders },
  { value: "list", Icon: IconList },
] as const;
type Mode = (typeof modes)[number]["value"];

function savedMode(): Mode {
  try {
    return localStorage.getItem(MODE_KEY) === "list" ? "list" : "slider";
  } catch {
    return "slider";
  }
}

// Keep the label, dot and thumb on the same axis, including the two rounded caps.
function stopPosition(ratio: number) {
  return `calc(${EFFORT_TRACK_INSET}px + (100% - ${EFFORT_TRACK_HEIGHT}px) * ${ratio})`;
}

export function EffortParticleSlider({
  options,
  value,
  onChange,
  onDismiss,
  compact,
  onReset,
  resetDisabled = false,
  label = msg("思考强度"),
  subtitle,
  onSubtitleClick,
  showFastToggle = false,
  fastActive = false,
  onToggleFast,
  disabled = false,
  className,
}: EffortParticleSliderProps) {
  const [mode, setMode] = useState(savedMode);
  const changeMode = (next: Mode) => {
    setMode(next);
    try {
      localStorage.setItem(MODE_KEY, next);
    } catch { /* Keep the current selection when storage is unavailable. */ }
  };
  const trackRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const draggingRef = useRef(false);
  const dragIndexRef = useRef<number | null>(null);
  const sizeRef = useRef<{ width: number; height: number; dpr: number }>({
    width: 0,
    height: EFFORT_TRACK_HEIGHT,
    dpr: 1,
  });

  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [reducedMotion, setReducedMotion] = useState<boolean>(() => prefersReducedMotion());

  const controlledIndex = resolveEffortIndex(options, value);
  const currentView = controlledIndex < 0 ? "list" : mode;
  const displayIndex = dragIndex !== null
    ? clampStopIndex(dragIndex, options.length)
    : controlledIndex;
  const activeOption = options[displayIndex];
  const optionCount = options.length;
  const stopRatio = (index: number) => optionCount <= 1 ? 0.5 : index / (optionCount - 1);
  const activeRatio = stopRatio(Math.max(0, displayIndex));
  const energy = computeEffortEnergy(displayIndex, optionCount, activeOption?.value);

  const animStateRef = useRef({
    targetRatio: activeRatio,
    displayRatio: activeRatio,
    energy,
    reducedMotion,
  });
  animStateRef.current.targetRatio = activeRatio;
  animStateRef.current.energy = energy;
  animStateRef.current.reducedMotion = reducedMotion;

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReducedMotion(mq.matches);
    const onChangeMedia = (event: MediaQueryListEvent) => {
      setReducedMotion(event.matches);
    };
    mq.addEventListener?.("change", onChangeMedia);
    return () => {
      mq.removeEventListener?.("change", onChangeMedia);
    };
  }, []);

  const drawStaticCanvasFrame = useCallback(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    const { width, height, dpr } = sizeRef.current;
    if (!ctx || width <= 0) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const fillW = Math.min(
      width,
      EFFORT_TRACK_HEIGHT +
        Math.max(0, width - EFFORT_TRACK_HEIGHT) * animStateRef.current.targetRatio,
    );
    drawParticleFrame(ctx, width, height, fillW, animStateRef.current.energy, 0);
  }, []);

  useEffect(() => {
    const track = trackRef.current;
    const canvas = canvasRef.current;
    if (!track || !canvas || optionCount === 0) return;
    if (!disabled) track.focus({ preventScroll: true });

    const syncSize = () => {
      const rect = track.getBoundingClientRect();
      const width = Math.max(0, Math.round(rect.width));
      const height = Math.max(EFFORT_TRACK_HEIGHT, Math.round(rect.height));
      const dpr = Math.min(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1, 2);
      sizeRef.current = { width, height, dpr };
      const targetW = Math.round(width * dpr);
      const targetH = Math.round(height * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
    };

    syncSize();

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        syncSize();
        if (animStateRef.current.reducedMotion) {
          drawStaticCanvasFrame();
        }
      });
      observer.observe(track);
    }

    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return () => observer?.disconnect();
    }

    if (reducedMotion) {
      drawStaticCanvasFrame();
      return () => observer?.disconnect();
    }

    let rafId = 0;
    let disposed = false;
    const startMs = performance.now();

    const tick = (nowMs: number) => {
      if (disposed) return;
      const { width, height, dpr } = sizeRef.current;
      const state = animStateRef.current;
      state.displayRatio += (state.targetRatio - state.displayRatio) * 0.24;
      if (Math.abs(state.targetRatio - state.displayRatio) < 0.001) {
        state.displayRatio = state.targetRatio;
      }
      if (width > 0) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        const fillW = Math.min(
          width,
          EFFORT_TRACK_HEIGHT + Math.max(0, width - EFFORT_TRACK_HEIGHT) * state.displayRatio,
        );
        drawParticleFrame(
          ctx,
          width,
          height,
          fillW,
          state.energy,
          (nowMs - startMs) / 1000,
        );
      }
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);

    return () => {
      disposed = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      observer?.disconnect();
    };
  }, [currentView, disabled, optionCount, reducedMotion, drawStaticCanvasFrame]);

  useEffect(() => {
    if (!reducedMotion || optionCount === 0) return;
    drawStaticCanvasFrame();
  }, [reducedMotion, optionCount, activeRatio, energy, drawStaticCanvasFrame]);

  const commitIndex = useCallback(
    (nextIndex: number) => {
      if (disabled || optionCount === 0) return;
      const clamped = clampStopIndex(nextIndex, optionCount);
      const nextOption = options[clamped];
      if (nextOption && nextOption.value !== value) {
        onChange(nextOption.value);
      }
    },
    [disabled, optionCount, options, value, onChange],
  );

  const indexFromPointer = useCallback(
    (clientX: number): number => {
      const track = trackRef.current;
      if (!track) return displayIndex;
      const rect = track.getBoundingClientRect();
      return snapPointerToStopIndex({
        clientX,
        rectLeft: rect.left,
        rectWidth: rect.width,
        optionCount,
        trackInset: EFFORT_TRACK_INSET,
      });
    },
    [displayIndex, optionCount],
  );

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled || optionCount === 0) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    draggingRef.current = true;
    const nextIdx = indexFromPointer(event.clientX);
    dragIndexRef.current = nextIdx;
    setDragIndex(nextIdx);
    event.currentTarget.focus({ preventScroll: true });
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // ignore synthetic events without active pointer
    }
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current || disabled) return;
    const nextIdx = indexFromPointer(event.clientX);
    if (nextIdx !== dragIndexRef.current) {
      dragIndexRef.current = nextIdx;
      setDragIndex(nextIdx);
    }
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    const finalIdx = indexFromPointer(event.clientX);
    dragIndexRef.current = null;
    setDragIndex(null);
    try {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    } catch {
      // ignore
    }
    commitIndex(finalIdx);
  };

  const handlePointerCancel = (event: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    dragIndexRef.current = null;
    setDragIndex(null);
    try {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    } catch {
      // ignore
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || optionCount === 0) return;
    if (isImeComposing(event)) return;
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      onDismiss?.();
      return;
    }
    const next = stepEffortStopIndex(displayIndex, event.key, optionCount);
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    commitIndex(next);
  };

  if (optionCount === 0) return null;

  const isLowBaseline = energy < 0.22;
  const trackFillGradient = isLowBaseline
    ? "linear-gradient(90deg, #334155 0%, #3b5598 58%, #4f46e5 100%)"
    : energy >= 0.85
      ? "linear-gradient(90deg, #1d4ed8 0%, #3b4fe4 35%, #6366f1 65%, #a855f7 100%)"
      : "linear-gradient(90deg, #1d4ed8 0%, #3b4fe4 38%, #6366f1 68%, #9333ea 100%)";

  const thumbGlowAlpha = (0.10 + energy * 0.18).toFixed(2);
  const thumbShadow = dragIndex !== null
    ? "0 2px 8px rgb(15 23 42 / 0.32), 0 0 14px rgb(139 92 246 / 0.56)"
    : `0 1px 4px rgb(15 23 42 / 0.26), 0 0 10px rgb(99 102 241 / ${thumbGlowAlpha})`;

  const currentLabel = activeOption?.headerLabel ?? activeOption?.label ?? msg("未知");
  const labelWidth = optionCount <= 1
    ? "100%"
    : `calc((100% - ${EFFORT_TRACK_HEIGHT}px) / ${optionCount - 1})`;

  return (
    <div
      className={`flex flex-col gap-2 ${className ?? ""}`}
      data-effort-energy={energy.toFixed(2)}
      data-reduced-motion={reducedMotion ? "true" : "false"}
    >
      <div className="flex items-center gap-1 px-1 pt-0.5">
        <span className="shrink-0 text-ui font-medium text-ink">{label}</span>
        <span
          title={currentLabel}
          className="mr-auto min-w-0 truncate rounded-md bg-blue-soft px-1.5 py-0.5 text-ui-sm font-medium text-blue"
        >
          {currentLabel}
        </span>
        {onReset && !(compact && resetDisabled) && (
          <button
            type="button"
            onClick={onReset}
            disabled={disabled || resetDisabled}
            title={msg("重置为默认")}
            aria-label={msg("重置为默认")}
            className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-30"
          >
            <EffortResetIcon size={14} />
          </button>
        )}
        <div role="group" aria-label={msg("档位选择方式")} className="seg-track shrink-0">
          <SelectionThumb value={currentView} />
          {modes.map(({ value: view, Icon }) => {
            const title = view === "slider" ? msg("滑档选择") : msg("列表选择");
            return (
              <button
                key={view}
                type="button"
                disabled={disabled || (view === "slider" && controlledIndex < 0)}
                title={title}
                aria-label={title}
                aria-pressed={currentView === view}
                onClick={() => changeMode(view)}
                className={`flex h-[22px] w-7 items-center justify-center rounded-md transition-colors ${currentView === view ? "seg-thumb" : "text-muted hover:text-ink"} disabled:opacity-50`}
              >
                <Icon size={14} />
              </button>
            );
          })}
        </div>
      </div>

      {currentView === "list" ? (
        <ModelEffortList
          label={label}
          options={options}
          value={value}
          compact={compact}
          disabled={disabled}
          onSelect={(next) => {
            if (disabled) return;
            if (next !== value) onChange(next);
            onDismiss?.();
          }}
        />
      ) : (
        <div className={compact ? "mx-1.5 pt-1" : "mx-2.5 pt-1"}>
          {/* Particle Capsule Track */}
          <div
            ref={trackRef}
            role="slider"
            tabIndex={disabled ? -1 : 0}
            aria-label={label}
            aria-valuemin={0}
            aria-valuemax={Math.max(0, optionCount - 1)}
            aria-valuenow={displayIndex}
            aria-valuetext={currentLabel}
            aria-disabled={disabled || undefined}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerCancel}
            onKeyDown={handleKeyDown}
            className={`group/track relative w-full select-none rounded-full outline-none touch-none ${
              disabled ? "cursor-not-allowed opacity-55" : "cursor-pointer"
            } focus-visible:ring-2 focus-visible:ring-[#6366f1]/60 focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--surface-elevated)]`}
            style={{
              height: EFFORT_TRACK_HEIGHT,
              background: "color-mix(in srgb, var(--ink) 6%, var(--surface))",
              boxShadow: "inset 0 1px 2px rgb(0 0 0 / 0.08), inset 0 0 0 1px var(--line)",
            }}
          >
            {/* Clipped Luminous Fill + Particle Canvas */}
            <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-full">
              <div
                className={`absolute inset-y-0 left-0 rounded-full ${
                  dragIndex === null
                    ? "transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
                    : ""
                }`}
                style={{
                  width: `calc(${EFFORT_TRACK_HEIGHT}px + (100% - ${EFFORT_TRACK_HEIGHT}px) * ${activeRatio})`,
                  backgroundImage: trackFillGradient,
                  boxShadow:
                    "inset 0 1px 0 rgb(255 255 255 / 0.30), inset 0 -1px 0 rgb(0 0 0 / 0.16)",
                }}
              />
              <canvas
                ref={canvasRef}
                aria-hidden="true"
                className="absolute inset-0 h-full w-full"
              />
            </div>

            {/* Discrete Stop Tick Markers */}
            <div className="pointer-events-none absolute inset-0">
              {options.map((option, idx) => {
                if (idx === displayIndex) return null;
                const filled = idx < displayIndex;
                return (
                  <span
                    key={option.value}
                    aria-hidden="true"
                    className={`absolute top-1/2 h-[3.5px] w-[3.5px] -translate-x-1/2 -translate-y-1/2 rounded-full transition-colors ${
                      filled ? "bg-white/45" : "bg-[var(--subtle)]/65"
                    }`}
                    style={{ left: stopPosition(stopRatio(idx)) }}
                  />
                );
              })}
            </div>

            {/* Glowing White Thumb */}
            <span
              aria-hidden="true"
              className={`pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[var(--control-thumb,#ffffff)] ring-1 ring-black/10 ${
                dragIndex !== null
                  ? "scale-[1.06]"
                  : "transition-[left,transform,box-shadow] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none group-hover/track:scale-[1.03]"
              }`}
              style={{
                left: stopPosition(activeRatio),
                height: EFFORT_THUMB_SIZE,
                width: EFFORT_THUMB_SIZE,
                boxShadow: thumbShadow,
              }}
            />
          </div>

          <div className="relative mt-1 h-6">
            {options.map((option, idx) => (
              <button
                key={option.value}
                type="button"
                tabIndex={-1}
                disabled={disabled}
                title={option.description ? `${option.label} · ${option.description}` : option.label}
                aria-pressed={idx === displayIndex}
                onClick={() => {
                  commitIndex(idx);
                  trackRef.current?.focus({ preventScroll: true });
                }}
                style={{
                  left: stopPosition(stopRatio(idx)),
                  width: labelWidth,
                  maxWidth: optionCount > 1 && (idx === 0 || idx === optionCount - 1) ? (compact ? 32 : 40) : undefined,
                }}
                className={`absolute top-0 h-6 -translate-x-1/2 truncate rounded-md text-center text-ui-sm transition-colors hover:bg-hover ${
                  compact && optionCount >= 7 ? "[font-size:min(12px,var(--ui-size))]" : ""
                } ${idx === displayIndex ? "font-semibold text-blue" : "text-muted hover:text-ink"}`}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {(showFastToggle || subtitle) && (
        <div className="flex flex-col gap-0.5 border-t border-line pt-1.5">
          {showFastToggle && (
            <button
              type="button"
              onClick={onToggleFast}
              disabled={disabled || !onToggleFast}
              aria-pressed={fastActive}
              title={fastActive ? msg("关闭快速模式") : msg("开启快速模式")}
              aria-label={fastActive ? msg("关闭快速模式") : msg("开启快速模式")}
              className="flex h-7 w-full items-center gap-1.5 rounded-lg px-1.5 text-ui-sm text-muted transition-colors hover:bg-hover hover:text-ink disabled:pointer-events-none disabled:opacity-50"
            >
              <EffortBoltIcon
                size={13.5}
                filled={fastActive}
                className={fastActive ? "text-[#8b5cf6]" : "text-muted"}
              />
              <span className="mr-auto shrink-0">{msg("快速模式")}</span>
              <span
                aria-hidden="true"
                className={`relative inline-flex h-[16px] w-[28px] shrink-0 items-center rounded-full transition-colors ${
                  fastActive ? "bg-[#8b5cf6]" : "bg-[color-mix(in_srgb,var(--ink)_18%,transparent)]"
                }`}
              >
                <span
                  className={`inline-block h-3 w-3 rounded-full bg-[var(--control-thumb,#ffffff)] shadow-xs transition-transform motion-reduce:transition-none ${
                    fastActive ? "translate-x-[14px]" : "translate-x-[2px]"
                  }`}
                />
              </span>
            </button>
          )}
          {subtitle && (
            onSubtitleClick ? (
              <button
                type="button"
                disabled={disabled}
                onClick={onSubtitleClick}
                title={msg("切换模型 · {model}", { model: subtitle })}
                aria-label={msg("切换模型（当前 {model}）", { model: subtitle })}
                className="flex h-7 w-full items-center gap-1 rounded-lg px-1.5 text-ui-sm text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <span className="mr-auto shrink-0">{msg("模型")}</span>
                <span className="truncate text-ink">{subtitle}</span>
                <IconChevronRight size={13} />
              </button>
            ) : (
              <div className="truncate px-1.5 py-1 text-ui-sm text-muted">{subtitle}</div>
            )
          )}
        </div>
      )}
    </div>
  );
}
