import { isPluginId, type HarnessId } from "../harness";
import { CODEX_PROMPT_PATH, harnessPaths } from "./Icons";

type Mark = keyof typeof harnessPaths;
type Point = { x: number; y: number };

// Sample the same vector paths used by the static icons. The varying viewBox
// margins are normalized here so each silhouette occupies about 14 of 16 units.
function sampleMark(ctx: CanvasRenderingContext2D, id: Mark): Point[] {
  const path = new Path2D(harnessPaths[id]);
  if (id === "codex") path.addPath(new Path2D(CODEX_PROMPT_PATH));
  if (id === "opencode") path.roundRect(4, 3, 16, 18, 2);
  const filled = id === "claude" || id === "antigravity";
  const scale = { claude: 0.71, codex: 0.64, antigravity: 0.87, pi: 0.72, kimi: 0.76, opencode: 0.72, plugin: 0.72 }[id];
  const centerY = id === "antigravity" ? 11.65 : id === "codex" ? 11.5 : 12;
  const points: Point[] = [];
  ctx.save();
  ctx.resetTransform();
  ctx.lineCap = ctx.lineJoin = "round";
  ctx.lineWidth = id === "kimi" ? 2.1 : 0.65;
  for (let row = -22; row <= 22; row++) {
    for (let col = -22; col <= 22; col++) {
      const x = col * 0.32;
      const y = row * 0.32;
      const u = 12 + x / scale;
      const v = centerY + y / scale;
      const inside = filled ? ctx.isPointInPath(path, u, v) : ctx.isPointInStroke(path, u, v);
      if (inside || (id === "kimi" && Math.hypot(u - 19, v - 5) < 1.7)) points.push({ x, y });
    }
  }
  ctx.restore();
  return points;
}

// Choose evenly spaced samples instead of letting solid areas fill up with dots.
// This runs once per runtime and keeps the density constant during a morph.
export function makeCloud(points: Point[]) {
  const count = Math.min(points.length, 48);
  const nearest = new Float32Array(points.length).fill(Infinity);
  let next = 0;
  return Array.from({ length: count }, (_, i) => {
    const mark = points[next];
    let farthest = 0;
    for (let j = 0; j < points.length; j++) {
      const dx = mark.x - points[j].x;
      const dy = mark.y - points[j].y;
      nearest[j] = Math.min(nearest[j], dx * dx + dy * dy);
      if (nearest[j] > farthest) {
        next = j;
        farthest = nearest[j];
      }
    }
    // Use the golden angle to distribute the particles around the sphere.
    const y = 1 - (2 * i + 1) / count;
    return { mark, y, radius: Math.sqrt(1 - y * y), angle: i * 2.399963 };
  });
}

type Cloud = ReturnType<typeof makeCloud>;
const clouds = new Map<Mark, Cloud>();

export function runtimeCloud(ctx: CanvasRenderingContext2D, harness?: HarnessId) {
  const id = !harness || isPluginId(harness) ? "plugin" : harness;
  let cloud = clouds.get(id);
  if (!cloud) {
    cloud = makeCloud(sampleMark(ctx, id));
    clouds.set(id, cloud);
  }
  return cloud;
}

const smooth = (t: number) => {
  const v = Math.min(1, Math.max(0, t));
  return v * v * (3 - 2 * v);
};

export type ParticleState = "running" | "success" | "unread";
export const SUCCESS_MS = 2100;
export const UNREAD_MS = 3200;

export function particlePhase(state: ParticleState, elapsed: number, reduced: boolean, rotationMs = elapsed) {
  const t = rotationMs % 8200;
  const mark = reduced ? 1 : 1 - smooth((t - 640) / 520) + smooth((t - 7680) / 520);
  if (state === "running") return { mark, check: 0, halo: 0, pulse: 0, opacity: 1 };
  const check = reduced ? 1 : smooth(elapsed / 390);
  const halo = state === "unread" ? reduced ? 1 : smooth((elapsed - 980) / 430) : 0;
  const pulse = !reduced && halo === 1 && elapsed < UNREAD_MS
    ? Math.sin((elapsed - 1410) / (UNREAD_MS - 1410) * 2 * Math.PI) ** 2 : 0;
  const opacity = state === "success" && !reduced ? 1 - smooth((elapsed - 1820) / 280) : 1;
  return { mark: check < 1 ? mark : 0, check, halo, pulse, opacity };
}

export function paintParticles(
  ctx: CanvasRenderingContext2D, cloud: Cloud, state: ParticleState,
  elapsed: number, rotationMs: number, reduced: boolean, showMark = true,
) {
  const { mark, check, halo, pulse, opacity } = particlePhase(state, elapsed, reduced, rotationMs);
  const symbol = showMark ? mark : 0;
  const angle = rotationMs * 0.00155;
  const tilt = 0.36 + Math.sin(angle * 0.37) * 0.25 + (cloud[0]?.mark.x ?? 0) * 0.09;
  const sin = Math.sin(tilt);
  const cos = Math.cos(tilt);
  const sphere = 1 - Math.max(symbol, check);
  ctx.clearRect(-8, -8, 16, 16);
  ctx.fillStyle = "#000";
  for (let i = 0; i < cloud.length; i++) {
    const p = cloud[i];
    const a = p.angle + angle;
    const z = Math.sin(a) * p.radius;
    const shade = (z * cos + p.y * sin + 1) / 2;
    let x = Math.cos(a) * p.radius * 6.9;
    let y = (p.y * cos - z * sin) * 6.9;
    x += (p.mark.x - x) * symbol;
    y += (p.mark.y - y) * symbol;
    if (check) {
      const t = Math.floor(i / 2) / (Math.ceil(cloud.length / 2) - 1);
      const offset = i % 2 ? 0.55 : -0.55;
      x += (11.4 * t - 5.7 - x) * check;
      y += ((t < 1 / 3 ? 11.4 * t : 7.6 - 11.4 * t) + offset - y) * check;
    }
    if (halo) {
      // One dotted halo around a compact core, with no continuous movement.
      const theta = i * Math.PI / 7;
      const r = i < 14 ? 5 + pulse * 0.9 : 0;
      x += (Math.cos(theta) * r - x) * halo;
      y += (Math.sin(theta) * r - y) * halo;
      if (halo === 1 && i > 14) break;
    }
    const radius = 0.47 + (shade * 0.2 - 0.105) * sphere + (i === 14 ? 2.24 + pulse * 0.28 : 0.02) * halo;
    ctx.globalAlpha = opacity * (1 - (1 - shade) * sphere * 0.8 - (i < 14 ? halo * 0.25 : 0));
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
  }
}
