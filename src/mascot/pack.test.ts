import { describe, expect, it } from "vitest";
import echo from "../../examples/harness-plugins/adapter-echo/mascot.json";
import { BUILTINS } from "../harness";
import { compileMascotPack, loadMascotPack } from "./pack";
import { BUILTIN_MASCOTS } from "./registry";
import { MASCOT_EVENTS, MASCOT_WEATHERS, type MascotPackSource } from "./types";

const base = (): MascotPackSource => ({
  format: 1,
  size: [4, 4],
  palette: { a: "#fff", b: "#11223344" },
  sprites: {
    "body.a": { rows: ["aaaa", "aaaa", "aaaa", "aaaa"] },
    "eyes.open": { x: 1, y: 1, rows: ["b.b"] },
    "eyes.shut": { x: 1, y: 2, rows: ["bbb"] },
    "hat.on": { y: -1, rows: ["bbbb"] },
  },
  poses: { stand: ["body.a", "eyes.open"], nap: ["@stand", "eyes.shut"] },
  clips: { idle: [{ draw: "@stand", ticks: 5 }, { draw: ["@nap", { sprite: "hat.on", dy: -1, back: true }] }] },
  on: { idle: "idle" },
});

const error = (patch: (pack: any) => void) => {
  const pack = base();
  patch(pack);
  return loadMascotPack(pack).error ?? "";
};

describe("mascot packs", () => {
  it("resolves poses, replaces layers slot by slot and merges pixel runs", () => {
    const pack = compileMascotPack(base());
    const [open, nap] = pack.on.idle.clips[0];
    expect(open).toMatchObject({ ticks: 5, dx: 0, dy: 0, gear: true });
    expect(open.draw.map(layer => layer.slot)).toEqual(["body", "eyes"]);
    expect(open.draw[0].runs).toEqual([0, 1, 2, 3].map(y => ({ x: 0, y, w: 4, color: 0 })));
    expect(open.draw[1].runs).toEqual([{ x: 1, y: 1, w: 1, color: 1 }, { x: 3, y: 1, w: 1, color: 1 }]);
    expect(nap.draw.map(layer => layer.slot)).toEqual(["hat", "body", "eyes"]);
    expect(nap.draw[2].runs).toEqual([{ x: 1, y: 2, w: 3, color: 1 }]);
    expect(nap.draw[0]).toMatchObject({ dy: -1, back: true });
  });

  it("fills in defaults and gives packs without an entrance one that rises from behind the rim", () => {
    const pack = compileMascotPack(base());
    expect(pack).toMatchObject({ cell: 3, width: 4, height: 4, peek: 2, name: "" });
    const rise = pack.on.enter.clips[0].map(frame => frame.dy);
    expect(rise[0]).toBeGreaterThan(4);
    expect(rise.at(-1)).toBe(0);
    expect(pack.on.exit.clips[0].map(frame => frame.dy)).toEqual([...rise].reverse());
  });

  it("applies theme colours over the base palette", () => {
    const source = { ...base(), themes: { light: { a: "#000000" } } };
    expect(compileMascotPack(source).colors).toEqual({ light: ["#000000", "#11223344"], dark: ["#fff", "#11223344"] });
  });

  it("compiles weighted pools and weather gear", () => {
    const source = base();
    source.clips.wave = [{ draw: "@stand" }];
    source.on.idle = ["idle", { clip: "wave", weight: 3 }];
    source.gear = { rain: { wear: ["hat.on"], on: "wave", idle: "wave", cover: [-1, 5, -2] }, snow: { wear: [{ draw: ["hat.on"], ticks: 4 }, { draw: [] }] } };
    const pack = compileMascotPack(source);
    expect(pack.on.idle.weights).toEqual([1, 3]);
    expect(pack.gear.rain).toMatchObject({ cover: [-1, 5, -2] });
    expect(pack.gear.rain!.wear).toHaveLength(1);
    expect(pack.gear.rain!.on).toBe(pack.on.idle.clips[1]);
    expect(pack.gear.snow!.wear.map(frame => frame.ticks)).toEqual([4, 1]);
  });

  it.each([
    ["an unknown sprite", (pack: any) => { pack.clips.idle[0].draw = ["body.b"]; }, "未知精灵 body.b"],
    ["an unknown pose", (pack: any) => { pack.clips.idle[0].draw = "@sit"; }, "未知姿势 @sit"],
    ["a pose cycle", (pack: any) => { pack.poses.stand = ["@nap"]; }, "循环引用"],
    ["an unknown clip", (pack: any) => { pack.on.pet = "purr"; }, "未知片段 purr"],
    ["a missing idle binding", (pack: any) => { pack.on = {}; }, "on.idle"],
    ["an unknown event", (pack: any) => { pack.on.dance = "idle"; }, "不支持字段 dance"],
    ["an unknown field", (pack: any) => { pack.script = "alert(1)"; }, "不支持字段 script"],
    ["a colour that is not hex", (pack: any) => { pack.palette.a = "url(https://example.com)"; }, "palette.a"],
    ["a pixel outside the palette", (pack: any) => { pack.sprites["body.a"].rows = ["az"]; }, "没有色键 z"],
    ["an oversized sprite", (pack: any) => { pack.sprites["body.a"].rows = ["a".repeat(65)]; }, "sprites.body.a.rows[0]"],
    ["a frame that never ends", (pack: any) => { pack.clips.idle[0].ticks = 601; }, "clips.idle[0].ticks"],
    ["an empty clip", (pack: any) => { pack.clips.idle = []; }, "clips.idle"],
    ["another format", (pack: any) => { pack.format = 2; }, "format"],
    ["a reversed cover", (pack: any) => { pack.gear = { rain: { wear: [], cover: [3, 1, 0] } }; }, "gear.rain.cover"],
  ])("rejects %s", (_, patch, message) => {
    expect(error(patch)).toContain(message);
  });

  it("rejects documents that are not packs at all", () => {
    for (const source of [null, [], "pack", 1]) expect(loadMascotPack(source).error).toContain("必须是对象");
  });
});

describe("built-in mascots", () => {
  it.each(BUILTINS.map(harness => harness.id))("%s ships a complete pack", id => {
    const pack = compileMascotPack(BUILTIN_MASCOTS[id]);
    for (const event of MASCOT_EVENTS) expect(pack.on[event], event).toBeDefined();
    for (const weather of MASCOT_WEATHERS) {
      const gear = pack.gear[weather];
      expect(gear?.on, weather).toBeDefined();
      expect(gear?.off, weather).toBeDefined();
      expect(gear?.idle, weather).toBeDefined();
    }
    expect(pack.gear.rain!.cover).toBeDefined();
    expect(pack.on.enter.clips[0].at(-1)).toMatchObject({ dx: 0, dy: 0 });
    for (const state of ["idle", "work", "sleep", "walk"] as const) {
      for (const clip of pack.on[state]!.clips) expect(clip.every(frame => frame.dy === 0 || state === "idle")).toBe(true);
    }
  });

  it("keeps the example plugin's pack valid", () => {
    const pack = compileMascotPack(echo);
    expect(pack).toMatchObject({ name: "Echo", width: 12, height: 9, peek: 5 });
    expect(Object.keys(pack.gear).sort()).toEqual(["rain", "snow", "sunny"]);
  });

  it("keeps every built-in pack within the size a plugin may ship", () => {
    for (const source of Object.values(BUILTIN_MASCOTS)) expect(JSON.stringify(source).length).toBeLessThan(128 * 1024);
  });
});
