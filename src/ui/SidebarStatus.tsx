import { useEffect, useRef, useState, type ReactNode } from "react";
import { harnessLabel, type HarnessId } from "../harness";
import { msg } from "../locale";
import type { Entry } from "../sidebar-order";
import { paintParticles, runtimeCloud, SUCCESS_MS, type ParticleState } from "./sidebar-particles";

export function StatusDot({ tone = "unread", size = 9 }: { tone?: "unread" | "error"; size?: number }) {
  return <span className="sidebar-status-dot shrink-0" data-tone={tone} style={{ width: size, height: size }} aria-hidden="true" />;
}

export function ParticleGlyph({ harness, state, startedAt, finishedAt, size = 18 }: {
  harness?: HarnessId;
  state: ParticleState;
  startedAt?: number;
  finishedAt?: number;
  size?: number;
}) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current!;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const scale = canvas.width / 16;
    ctx.setTransform(scale, 0, 0, scale, canvas.width / 2, canvas.height / 2);
    const cloud = runtimeCloud(ctx, harness);
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const start = startedAt ?? Date.now();
    const end = finishedAt ?? 0;
    let frame = 0;
    let last = 0;
    let visible = true;
    const draw = () => {
      const now = Date.now();
      const elapsed = Math.max(0, now - (state === "running" ? start : end));
      const animating = state === "running" || elapsed < SUCCESS_MS;
      if (!motion.matches && visible && animating) frame = requestAnimationFrame(draw);
      if (animating && now - last < 30) return;
      last = now;
      paintParticles(ctx, cloud, state, elapsed, Math.max(0, now - start), motion.matches, Boolean(harness));
    };
    const refresh = () => {
      cancelAnimationFrame(frame);
      last = 0;
      if (visible) draw();
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      refresh();
    });
    observer.observe(canvas);
    motion.addEventListener("change", refresh);
    draw();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      motion.removeEventListener("change", refresh);
    };
  }, [harness, state, startedAt, finishedAt]);

  return <canvas ref={ref} className="sidebar-particles" width={64} height={64} style={{ width: size, height: size }} aria-hidden="true" />;
}

type StatusEntry = Pick<Entry, "status" | "harness" | "startedAt" | "finishedAt" | "error">;

export function SidebarStatus({ entry, children }: { entry: StatusEntry; children?: ReactNode }) {
  const { status, harness, startedAt, finishedAt, error } = entry;
  const [expired, setExpired] = useState<number>();
  const success = (status === "idle" || status === "live") && finishedAt != null && finishedAt !== expired &&
    Date.now() - finishedAt < SUCCESS_MS;
  useEffect(() => {
    if (!success) return;
    const timer = window.setTimeout(() => setExpired(finishedAt), finishedAt + SUCCESS_MS - Date.now());
    return () => window.clearTimeout(timer);
  }, [success, finishedAt]);

  if (status === "pending") {
    return <span title={msg("等待确认")} className="flex items-center gap-1 whitespace-nowrap rounded-md bg-warn-soft px-1.5 py-px text-ui-xs font-medium text-warn">
      <span className="pulse-dot !size-[5px] bg-warn" />{msg("待确认")}
    </span>;
  }
  if (status === "error") {
    const label = error ? `${msg("出错")} · ${error}` : msg("出错");
    return <span className="sidebar-state flex size-[18px] shrink-0 items-center justify-center" role="img" title={label} aria-label={msg("出错")}>
      <StatusDot tone="error" />
    </span>;
  }
  if (status === "unread") {
    const label = `${harnessLabel(harness)} · ${msg("有新回复")}`;
    return <span className="sidebar-state flex size-[18px] shrink-0 items-center justify-center" role="img" title={label} aria-label={label}>
      <StatusDot tone="unread" />
    </span>;
  }
  if (status === "running" || success) {
    const state = status === "running" ? "running" : "success";
    const label = harnessLabel(harness) + " · " + (state === "running" ? msg("运行中") : msg("已完成"));
    return <span className="sidebar-state flex size-[18px] shrink-0 items-center justify-center" role="img" title={label} aria-label={label}>
      <ParticleGlyph harness={harness} state={state} startedAt={startedAt} finishedAt={finishedAt} />
    </span>;
  }
  return children ?? null;
}
