import { msg } from "../locale";
import {
  MASCOT_EVENTS,
  MASCOT_FORMAT,
  MASCOT_WEATHERS,
  type MascotClip,
  type MascotDraw,
  type MascotFrame,
  type MascotGear,
  type MascotPack,
  type MascotPool,
  type MascotRun,
} from "./types";

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/;
const COLOR = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const LIMITS = { colors: 64, sprites: 512, side: 64, poses: 256, clips: 256, frames: 240, totalFrames: 6000, layers: 48, pool: 32, ticks: 600, offset: 128, depth: 8 };

export class MascotPackError extends Error {}

type Dict = Record<string, unknown>;
type Layer = Omit<MascotDraw, "runs"> & { sprite: string };

function fail(path: string, message: string): never {
  throw new MascotPackError(msg("{path}：{message}", { path, message }));
}

function dict(value: unknown, path: string, keys?: readonly string[]): Dict {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(path, msg("必须是对象"));
  const unknown = keys && Object.keys(value).find(key => !keys.includes(key));
  if (unknown) fail(path, msg("不支持字段 {field}", { field: unknown }));
  return value as Dict;
}

function list(value: unknown, path: string, max: number, min = 0): unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) fail(path, msg("必须是 {min} 到 {max} 项的数组", { min, max }));
  return value;
}

function int(value: unknown, path: string, min: number, max: number, fallback?: number): number {
  if (value === undefined && fallback !== undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) fail(path, msg("必须是 {min} 到 {max} 的整数", { min, max }));
  return value as number;
}

function flag(value: unknown, path: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") fail(path, msg("必须是 true 或 false"));
  return value;
}

function entries(value: unknown, path: string, max: number): [string, unknown][] {
  const rows = Object.entries(dict(value, path));
  if (rows.length > max) fail(path, msg("最多 {max} 项", { max }));
  for (const [name] of rows) if (!NAME.test(name)) fail(path, msg("名称无效：{name}", { name }));
  return rows;
}

function palette(value: unknown, path: string, known?: Map<string, number>): [string, string][] {
  const rows = Object.entries(dict(value, path));
  if (rows.length > LIMITS.colors) fail(path, msg("最多 {max} 种颜色", { max: LIMITS.colors }));
  for (const [key, color] of rows) {
    if (!/^[!-~]$/.test(key) || key === ".") fail(path, msg("色键必须是除 . 以外的单个可见 ASCII 字符：{key}", { key }));
    if (known && !known.has(key)) fail(path, msg("主题只能覆盖 palette 中已有的色键：{key}", { key }));
    if (typeof color !== "string" || !COLOR.test(color)) fail(`${path}.${key}`, msg("颜色必须是 #rgb、#rgba、#rrggbb 或 #rrggbbaa"));
  }
  return rows as [string, string][];
}

export function compileMascotPack(source: unknown): MascotPack {
  const root = dict(source, "mascot", ["format", "name", "cell", "size", "peek", "palette", "themes", "sprites", "poses", "clips", "on", "gear"]);
  if (root.format !== MASCOT_FORMAT) fail("format", msg("当前只支持 {format}", { format: MASCOT_FORMAT }));
  if (root.name !== undefined && (typeof root.name !== "string" || root.name.length > 64)) fail("name", msg("必须是不超过 {max} 个字符的文本", { max: 64 }));
  const cell = int(root.cell, "cell", 2, 4, 3);
  const size = list(root.size, "size", 2, 2);
  const width = int(size[0], "size[0]", 4, 48);
  const height = int(size[1], "size[1]", 4, 48);
  const peek = int(root.peek, "peek", 1, height, Math.min(height, Math.ceil(height / 2)));

  const base = palette(root.palette, "palette");
  if (!base.length) fail("palette", msg("至少需要一种颜色"));
  const index = new Map(base.map(([key], i): [string, number] => [key, i]));
  const themes = dict(root.themes ?? {}, "themes", ["light", "dark"]);
  const themed = (name: "light" | "dark") => {
    const colors = base.map(([, color]) => color);
    for (const [key, color] of palette(themes[name] ?? {}, `themes.${name}`, index)) colors[index.get(key)!] = color;
    return colors;
  };

  const sprites = new Map<string, MascotRun[]>();
  for (const [name, raw] of entries(root.sprites, "sprites", LIMITS.sprites)) {
    const path = `sprites.${name}`;
    const sprite = dict(raw, path, ["x", "y", "rows"]);
    const x = int(sprite.x, `${path}.x`, -LIMITS.offset, LIMITS.offset, 0);
    const y = int(sprite.y, `${path}.y`, -LIMITS.offset, LIMITS.offset, 0);
    const runs: MascotRun[] = [];
    list(sprite.rows, `${path}.rows`, LIMITS.side).forEach((row, r) => {
      if (typeof row !== "string" || row.length > LIMITS.side) fail(`${path}.rows[${r}]`, msg("必须是不超过 {max} 个字符的文本", { max: LIMITS.side }));
      for (let c = 0; c < row.length; c++) {
        if (row[c] === ".") continue;
        const color = index.get(row[c]);
        if (color === undefined) fail(`${path}.rows[${r}]`, msg("palette 中没有色键 {key}", { key: row[c] }));
        const last = runs[runs.length - 1];
        if (last && last.y === y + r && last.color === color && last.x + last.w === x + c) last.w++;
        else runs.push({ x: x + c, y: y + r, w: 1, color });
      }
    });
    sprites.set(name, runs);
  }

  const poseSources = new Map<string, unknown>(root.poses === undefined ? [] : entries(root.poses, "poses", LIMITS.poses));
  const poses = new Map<string, Layer[]>();
  const offset = (value: unknown, path: string) => int(value, path, -LIMITS.offset, LIMITS.offset, 0);

  function layers(value: unknown, path: string, trail: string[]): Layer[] {
    const out: Layer[] = [];
    list(typeof value === "string" ? [value] : value, path, LIMITS.layers).forEach((raw, i) => {
      const at = `${path}[${i}]`;
      if (typeof raw === "string" && raw.startsWith("@")) {
        out.push(...pose(raw.slice(1), at, trail));
        return;
      }
      const layer = typeof raw === "string" ? { sprite: raw } : dict(raw, at, ["sprite", "dx", "dy", "flip", "back"]);
      if (typeof layer.sprite !== "string" || !sprites.has(layer.sprite)) fail(at, msg("未知精灵 {name}", { name: String(layer.sprite) }));
      out.push({
        sprite: layer.sprite,
        slot: layer.sprite.split(".")[0],
        dx: offset(layer.dx, `${at}.dx`),
        dy: offset(layer.dy, `${at}.dy`),
        flip: flag(layer.flip, `${at}.flip`, false),
        back: flag(layer.back, `${at}.back`, false),
      });
    });
    if (out.length > LIMITS.layers) fail(path, msg("展开后最多 {max} 层", { max: LIMITS.layers }));
    return out;
  }

  function pose(name: string, path: string, trail: string[]): Layer[] {
    const done = poses.get(name);
    if (done) return done;
    if (!poseSources.has(name)) fail(path, msg("未知姿势 @{name}", { name }));
    if (trail.includes(name) || trail.length >= LIMITS.depth) fail(path, msg("姿势 @{name} 循环引用或嵌套过深", { name }));
    const result = layers(poseSources.get(name), `poses.${name}`, [...trail, name]);
    poses.set(name, result);
    return result;
  }

  function stack(source: Layer[]): MascotDraw[] {
    const out: MascotDraw[] = [];
    for (const { sprite, ...layer } of source) {
      const draw = { ...layer, runs: sprites.get(sprite)! };
      const at = out.findIndex(item => item.slot === draw.slot);
      if (at >= 0) out[at] = draw;
      else if (draw.back) out.unshift(draw);
      else out.push(draw);
    }
    return out;
  }

  let totalFrames = 0;
  function frames(value: unknown, path: string): MascotClip {
    const rows = list(value, path, LIMITS.frames, 1);
    if ((totalFrames += rows.length) > LIMITS.totalFrames) fail(path, msg("全部片段合计最多 {max} 帧", { max: LIMITS.totalFrames }));
    return rows.map((raw, i): MascotFrame => {
      const at = `${path}[${i}]`;
      const frame = dict(raw, at, ["draw", "ticks", "dx", "dy", "bob", "gear"]);
      const bob = frame.bob === undefined ? [0, 0] : list(frame.bob, `${at}.bob`, 2, 2);
      return {
        draw: stack(layers(frame.draw, `${at}.draw`, [])),
        ticks: int(frame.ticks, `${at}.ticks`, 1, LIMITS.ticks, 1),
        dx: offset(frame.dx, `${at}.dx`),
        dy: offset(frame.dy, `${at}.dy`),
        bobX: offset(bob[0], `${at}.bob[0]`),
        bobY: offset(bob[1], `${at}.bob[1]`),
        gear: flag(frame.gear, `${at}.gear`, true),
      };
    });
  }

  const clips = new Map<string, MascotClip>();
  for (const [name, raw] of entries(root.clips, "clips", LIMITS.clips)) clips.set(name, frames(raw, `clips.${name}`));
  const clip = (name: unknown, path: string) => {
    const found = typeof name === "string" ? clips.get(name) : undefined;
    return found ?? fail(path, msg("未知片段 {name}", { name: String(name) }));
  };

  function pool(value: unknown, path: string): MascotPool {
    const out: MascotPool = { clips: [], weights: [] };
    list(typeof value === "string" ? [value] : value, path, LIMITS.pool, 1).forEach((raw, i) => {
      const at = `${path}[${i}]`;
      const entry = typeof raw === "string" ? { clip: raw } : dict(raw, at, ["clip", "weight"]);
      out.clips.push(clip(entry.clip, at));
      out.weights.push(int(entry.weight, `${at}.weight`, 1, 100, 1));
    });
    return out;
  }

  const bindings = dict(root.on, "on", MASCOT_EVENTS);
  const on: Partial<Record<(typeof MASCOT_EVENTS)[number], MascotPool>> = {};
  for (const event of MASCOT_EVENTS) if (bindings[event] !== undefined) on[event] = pool(bindings[event], `on.${event}`);
  const idle = on.idle ?? fail("on.idle", msg("必须绑定待机片段"));

  const rest = idle.clips[0][0];
  const rise = Array.from({ length: Math.ceil((height + 1) / 2) + 1 }, (_, i): MascotFrame => ({ ...rest, ticks: 1, dy: Math.max(0, height + 1 - i * 2) }));
  const once = (clip: MascotClip): MascotPool => ({ clips: [clip], weights: [1] });

  const gear: MascotPack["gear"] = {};
  const gearSources = dict(root.gear ?? {}, "gear", MASCOT_WEATHERS);
  for (const weather of MASCOT_WEATHERS) {
    if (gearSources[weather] === undefined) continue;
    const path = `gear.${weather}`;
    const raw = dict(gearSources[weather], path, ["wear", "on", "off", "idle", "cover"]);
    const wear = list(raw.wear, `${path}.wear`, LIMITS.frames);
    const animated = wear.length > 0 && wear.every(item => typeof item === "object" && item !== null && "draw" in item);
    const item: MascotGear = { wear: frames(animated ? wear : [{ draw: wear }], `${path}.wear`) };
    if (raw.on !== undefined) item.on = clip(raw.on, `${path}.on`);
    if (raw.off !== undefined) item.off = clip(raw.off, `${path}.off`);
    if (raw.idle !== undefined) item.idle = pool(raw.idle, `${path}.idle`);
    if (raw.cover !== undefined) {
      const cover = list(raw.cover, `${path}.cover`, 3, 3).map((value, i) => offset(value, `${path}.cover[${i}]`));
      if (cover[0] >= cover[1]) fail(`${path}.cover`, msg("左边界必须小于右边界"));
      item.cover = [cover[0], cover[1], cover[2]];
    }
    gear[weather] = item;
  }

  return {
    name: typeof root.name === "string" ? root.name : "",
    cell,
    width,
    height,
    peek,
    colors: { light: themed("light"), dark: themed("dark") },
    on: { ...on, idle, enter: on.enter ?? once(rise), exit: on.exit ?? once([...rise].reverse()) },
    gear,
  };
}

export function loadMascotPack(source: unknown): { pack: MascotPack; error?: undefined } | { pack?: undefined; error: string } {
  try {
    return { pack: compileMascotPack(source) };
  } catch (error) {
    if (error instanceof MascotPackError) return { error: error.message };
    throw error;
  }
}
