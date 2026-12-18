import type { ComposerWeatherMode } from "../settings";

type Weather = Exclude<ComposerWeatherMode, "off">;
type Brush = CanvasRenderingContext2D;
export interface SkyCover { left: number; right: number; top: number }
type Sky = (ctx: Brush, w: number, h: number, t: number, dark: boolean, cover?: SkyCover | null) => void;
const TAU = Math.PI * 2;
const fraction = (n: number) => n - Math.floor(n);
const clamp = (n: number) => Math.max(0, Math.min(1, n));
const noise = (i: number) => fraction(Math.sin(i * 78.233 + 7.31) * 43758.5453);

// Stable seeds keep positions continuous across resizes and React re-renders.
const particles = Array.from({ length: 180 }, (_, i) => ({
  x: fraction((i + 1) * 0.618033989),
  y: noise(i),
  depth: noise(i + 200),
  phase: noise(i + 400) * TAU,
  threshold: noise(i + 600),
}));

function dot(ctx: Brush, x: number, y: number, radius: number) {
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, TAU);
  ctx.fill();
}

function glow(ctx: Brush, x: number, y: number, rx: number, ry: number, color: string, opacity: number, core = 0) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(rx, ry);
  const gradient = ctx.createRadialGradient(0, 0, core, 0, 0, 1);
  gradient.addColorStop(0, color);
  gradient.addColorStop(1, color + "00");
  ctx.fillStyle = gradient;
  ctx.globalAlpha = opacity;
  ctx.fillRect(-1, -1, 2, 2);
  ctx.restore();
}

// Two different rhythms let a flurry build, subside and drift back across the card.
export function snowIntensity(time: number) {
  return 0.75 + 0.16 * Math.sin(time * 0.53) + 0.09 * Math.sin(time * 1.13 + 1);
}

function crystal(ctx: Brush, x: number, y: number, radius: number, angle: number) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.lineWidth = 0.8;
  ctx.beginPath();
  for (let arm = 0; arm < 6; arm++) {
    ctx.rotate(TAU / 6);
    ctx.moveTo(0, 0);
    ctx.lineTo(radius, 0);
    ctx.moveTo(radius * 0.77, -radius * 0.22);
    ctx.lineTo(radius * 0.55, 0);
    ctx.lineTo(radius * 0.77, radius * 0.22);
  }
  ctx.stroke();
  ctx.restore();
}

function snow(ctx: Brush, w: number, h: number, t: number, dark: boolean) {
  const intensity = snowIntensity(t);
  const wind = 19 * Math.sin(t * 0.58) + 9 * Math.sin(t * 0.91);
  const fall = t + 0.32 * Math.sin(t * 0.76);
  const count = Math.min(particles.length, Math.ceil(w * h / 490));
  ctx.fillStyle = ctx.strokeStyle = dark ? "#ecf6ff" : "#6ba5ea";
  for (let i = 0; i < count; i++) {
    const { x, y, depth, phase, threshold } = particles[i];
    const opacity = clamp((intensity - threshold) * 9);
    if (!opacity) continue;
    const travel = y + fall * (12 + 23 * depth + phase) / h;
    const drift = wind * (0.35 + depth) + Math.sin(phase + t * (0.7 + depth)) * (4 + 7 * depth);
    const px = fraction(x + Math.floor(travel) * 0.382 + drift / w) * w;
    const py = fraction(travel) * h;
    const twinkle = 0.88 + 0.12 * Math.sin(phase + t * 1.7);
    ctx.globalAlpha = opacity * twinkle * (0.43 + depth * 0.45) * clamp((h - py) / 6);
    if (depth > 0.94) crystal(ctx, px, py, 3.2 + threshold * 1.6, phase + t * 0.42);
    else dot(ctx, px, py, 0.68 + 1.32 * depth ** 2);
  }

  // A shallow, irregular bank follows the rounded top edge and swells after a flurry.
  const depth = 0.6 + 3.6 * snowIntensity(t - 1.6);
  ctx.beginPath();
  ctx.moveTo(9, h + 2);
  for (let x = 15; x < w - 12; x += 3) {
    const taper = clamp(Math.min(x - 12, w - 12 - x) / 12);
    const ridge = 0.45 * Math.sin(x * 0.086 + t * 0.32) + 0.3 * Math.sin(x * 0.21) + noise(x) * 0.7;
    ctx.lineTo(x, h - taper * (depth + ridge));
  }
  ctx.lineTo(w - 9, h + 2);
  ctx.quadraticCurveTo(w - 16, h, w - 23, h);
  ctx.lineTo(23, h);
  ctx.quadraticCurveTo(16, h, 9, h + 2);
  ctx.fillStyle = dark ? "#dcecff" : "#bddcff";
  ctx.strokeStyle = dark ? "#f1f8ff" : "#84b7ee";
  ctx.globalAlpha = 0.93;
  ctx.fill();
  ctx.globalAlpha = 0.78;
  ctx.lineWidth = 0.6;
  ctx.stroke();
}

function rain(ctx: Brush, w: number, h: number, t: number, dark: boolean, cover?: SkyCover | null) {
  const slant = 0.18 + Math.sin(t * 0.75) * 0.09;
  const roof = cover ? h + 1 - cover.top : 0;
  const count = Math.min(particles.length, Math.ceil(w * h / 1000));
  ctx.strokeStyle = ctx.fillStyle = dark ? "#96cee9" : "#498fc3";
  ctx.lineCap = "round";
  for (let i = 0; i < count; i++) {
    const { x, y, depth, phase } = particles[i];
    const travel = y + t * (165 + 150 * depth) / (h + 42);
    const py = fraction(travel) * (h + 42);
    const landing = fraction(x + Math.floor(travel) * 0.382) * (w - 28) + 14;
    const px = landing + (h - py) * slant;
    ctx.globalAlpha = (0.24 + depth * 0.39) * (0.84 + 0.16 * Math.sin(t + phase));
    ctx.lineWidth = 0.55 + depth * 0.55;
    if (cover && py > roof && px > cover.left && px < cover.right) {
      const p = (py - roof) / 24;
      if (p < 1) {
        ctx.globalAlpha *= 1 - p;
        dot(ctx, px - 5 * p, roof - 12 * p * (1 - p), 0.75);
        dot(ctx, px + 4 * p, roof - 8 * p * (1 - p), 0.6);
      }
    } else if (py <= h) {
      const length = 5 + depth * 10;
      ctx.beginPath();
      ctx.moveTo(px + slant * length, py - length);
      ctx.lineTo(px, py);
      ctx.stroke();
    } else {
      const p = (py - h) / 42;
      ctx.globalAlpha *= 1 - p;
      ctx.beginPath();
      ctx.ellipse(landing, h, 1 + p * 8, 0.4 + p, 0, 0, TAU);
      ctx.stroke();
      if (depth > 0.5) {
        dot(ctx, landing - 5 * p, h - 16 * p * (1 - p), 0.8);
        dot(ctx, landing + 3 * p, h - 10 * p * (1 - p), 0.65);
      }
    }
  }
}

function sunlight(ctx: Brush, w: number, h: number, t: number, dark: boolean) {
  const gold = dark ? "#ffda80" : "#ed9e23";
  const origin = w * 0.82 + Math.sin(t * 0.23) * w * 0.05;
  glow(ctx, origin, h * 0.18, w * 0.44, h * 1.1, "#ffbe44", dark ? 0.18 : 0.21);
  ctx.save();
  ctx.translate(origin, 0);
  ctx.rotate(0.56 + 0.07 * Math.sin(t * 0.34));
  for (const offset of [-125, -62, -38, 14, 86]) {
    glow(ctx, offset, 0, 14 + Math.abs(offset) * 0.2, h * 1.6, "#ffcb57", 0.18);
  }
  ctx.restore();
  ctx.fillStyle = gold;
  for (let i = 0; i < Math.min(particles.length, w / 12); i++) {
    const { x, y, depth, phase } = particles[i];
    const px = x * w + Math.sin(t * 0.62 + phase) * 9;
    const py = fraction(y - t * (3 + depth * 6) / h) * h;
    const light = 0.5 + 0.5 * Math.sin(phase + t * (1 + depth));
    ctx.globalAlpha = (0.15 + light * 0.72) * clamp((h - py) / 12);
    const r = 0.5 + depth * 1.1;
    dot(ctx, px, py, r);
    if (depth > 0.75 && light > 0.5) {
      const ray = r * 5 * (light - 0.5);
      ctx.fillRect(px - ray, py - 0.4, ray * 2, 0.8);
      ctx.fillRect(px - 0.4, py - ray, 0.8, ray * 2);
      glow(ctx, px, py, ray * 2, ray * 2, "#ffc449", 0.3);
    }
  }
}

function clouds(ctx: Brush, w: number, h: number, t: number, dark: boolean) {
  const tint = dark ? "#96aec7" : "#839ab8";
  const count = Math.ceil(w / 148) + 2;
  for (let i = 0; i < count; i++) {
    const { x, depth, phase } = particles[i];
    const px = fraction(i / count + t * (i % 2 ? 8 : 4) / (w + 320)) * (w + 320) - 160;
    const py = h * (0.39 + x * 0.51) + 4 * Math.sin(phase + t * 0.48);
    const size = 0.58 + depth * 0.55;
    ctx.save();
    ctx.translate(px, py);
    ctx.scale(size, size);
    glow(ctx, 0, 0, 130, 17, tint, 0.2);
    // A few overlapping tufts share a low misty base and drift at different depths.
    for (let j = 0; j < 6; j++) {
      const tuft = particles[i * 6 + j];
      const radius = 11 + tuft.depth * 18;
      const lift = radius * 0.48 + 2 * Math.sin(t * 0.34 + tuft.phase);
      glow(ctx, 21 * j - 55, -lift, radius * 1.38, radius, tint, 0.19, 0.52);
    }
    glow(ctx, 5, 6, 97, 12, dark ? "#cbd7eb" : "#ffffff", 0.16);
    ctx.restore();
  }
  ctx.fillStyle = tint;
  for (let i = 0; i < Math.min(particles.length, w / 15); i++) {
    const { x, y, depth, phase } = particles[i];
    ctx.globalAlpha = 0.2 + depth * 0.26;
    dot(ctx, fraction(x + t * (9 + depth * 11) / w) * w, y * h + Math.sin(t + phase) * 3, 0.5 + depth);
  }
}

const skies: Record<Weather, Sky> = { snow, rain, sunny: sunlight, cloudy: clouds };

export function drawSky(ctx: Brush, mode: Weather, width: number, height: number, time: number, dark: boolean, cover?: SkyCover | null) {
  ctx.clearRect(0, 0, width, height);
  ctx.save();
  skies[mode](ctx, width, height - 4, time, dark, cover);
  ctx.restore();
}

// Draw the larger detail at the top right, then rotate it into the opposite corner.
export function drawCorners(ctx: Brush, mode: Weather, w: number, h: number, dark: boolean) {
  const tint = {
    snow: dark ? "#bbdcff" : "#649fe1",
    rain: dark ? "#89caee" : "#529acb",
    sunny: "#ffbc40",
    cloudy: dark ? "#a6bed9" : "#94a9c4",
  }[mode];
  for (const right of [true, false]) {
    ctx.save();
    ctx.translate(right ? w : 0, right ? 0 : h);
    const scale = Math.min(1, w / 400) * (right ? 1 : 0.64);
    ctx.scale(right ? -scale : scale, right ? scale : -scale);
    glow(ctx, 6, 5, 176, 108, tint, mode === "sunny" ? 0.23 : 0.13);
    ctx.strokeStyle = ctx.fillStyle = tint;

    if (mode === "snow") {
      // Fine ice needles grow in from both edges, with tiny side branches.
      ctx.lineWidth = 0.65;
      for (let i = 0; i < 58; i++) {
        const offset = 110 * noise(i) ** 2;
        const length = (8 + noise(i + 60) * 33) * (1 - offset / 135);
        ctx.save();
        if (i % 3 === 0) ctx.transform(0, 1, 1, 0, 0, 0);
        ctx.translate(offset, 0);
        ctx.rotate(noise(i + 120) * 1.4 - 0.96);
        ctx.globalAlpha = (0.16 + noise(i + 180) * 0.32) * (1 - offset / 130);
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(0, length);
        for (let j = 1; j <= 4; j++) {
          const y = length * j / 6;
          const twig = length * (0.22 - j * 0.035);
          ctx.moveTo(-twig, y + twig * 0.7);
          ctx.lineTo(0, y);
          ctx.lineTo(twig, y + twig * 0.7);
        }
        ctx.stroke();
        ctx.restore();
      }
      for (let i = 0; i < 580; i++) {
        const x = noise(i) ** 1.5;
        const y = noise(i + 900) ** 1.4;
        ctx.globalAlpha = 0.5 * (1 - x) * (1 - y);
        dot(ctx, 160 * x, 118 * y, 0.25 + 0.65 * noise(i + 1600));
      }
    } else if (mode === "rain") {
      for (let i = 0; i < 55; i++) {
        const { x, y, depth } = particles[i];
        const r = 0.65 + 2.6 * depth ** 3;
        ctx.globalAlpha = 0.45 * (1 - x) * (1 - y);
        ctx.fillStyle = tint;
        dot(ctx, x * 125, y * 85, r);
        ctx.fillStyle = "#ffffff";
        dot(ctx, x * 125 - r * 0.28, y * 85 - r * 0.36, r * 0.44);
      }
    }
    ctx.restore();
  }
}
