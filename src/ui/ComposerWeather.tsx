import { useEffect, useRef } from "react";
import { useApp } from "../app-store";
import { drawCorners, drawSky } from "./composer-weather";

function fitCanvas(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  ctx.scale(dpr, dpr);
  return { width, height };
}

export function ComposerWeather({ quiet = false, preview = false }: { quiet?: boolean; preview?: boolean }) {
  const mode = useApp((s) => s.settings.composerWeather);
  const paused = useApp((s) => !preview && (s.tasksOpen || s.settingsOpen));
  const skyRef = useRef<HTMLCanvasElement>(null);
  const cornersRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const sky = skyRef.current;
    const corners = cornersRef.current;
    const ctx = sky?.getContext("2d");
    const detail = corners?.getContext("2d");
    if (!sky || !corners || !ctx || !detail || mode === "off") return;

    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    const interval = 1000 / (mode === "cloudy" ? 15 : 30);
    let dark = false;
    let frame = 0;
    let last = 0;
    let width = 0;
    let height = 0;

    const tick = (now: number) => {
      if (now - last >= interval - 1) {
        last = now;
        drawSky(ctx, mode, width, height, now / 1000, dark);
      }
      frame = requestAnimationFrame(tick);
    };

    const refresh = () => {
      cancelAnimationFrame(frame);
      if (document.hidden) return;
      dark = document.documentElement.dataset.theme === "dark";
      ({ width, height } = fitCanvas(sky, ctx));
      const size = fitCanvas(corners, detail);
      if (!width || !height) return;
      // Frost and condensation stay on the glass and only repaint on resize/theme changes.
      drawCorners(detail, mode, size.width, size.height, dark);
      last = performance.now();
      drawSky(ctx, mode, width, height, reduced.matches ? 0 : last / 1000, dark);
      if (!paused && !reduced.matches) frame = requestAnimationFrame(tick);
    };

    const resize = new ResizeObserver(refresh);
    resize.observe(corners);
    resize.observe(sky);
    // The app can resolve the system theme after this component has mounted.
    const theme = new MutationObserver(refresh);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    reduced.addEventListener("change", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      theme.disconnect();
      reduced.removeEventListener("change", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [mode, paused]);

  if (mode === "off") return null;
  return (
    <div aria-hidden="true" data-weather={mode} className="pointer-events-none absolute inset-0 -z-10 select-none rounded-[inherit]">
      <canvas
        ref={skyRef}
        className={`weather-sky absolute bottom-full left-0 -mb-[3px] w-full ${preview ? "h-24" : "h-[120px]"} ${quiet ? "weather-quiet" : ""}`}
      />
      <canvas ref={cornersRef} className="weather-glass absolute inset-0 size-full rounded-[inherit]" />
    </div>
  );
}
