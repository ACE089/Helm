import { describe, expect, it } from "vitest";
import { compileMascotPack } from "./pack";
import { MascotStage, type MascotView } from "./stage";
import type { MascotFrameSource, MascotPackSource } from "./types";

const mark = (name: string, ticks = 2, more: Partial<MascotFrameSource> = {}): MascotFrameSource[] => [{ draw: ["body.a", `${name}.m`], ticks, ...more }];

function source(patch: (pack: MascotPackSource) => void = () => {}): MascotPackSource {
  const names = ["idle", "yawn", "enter", "exit", "work", "walk", "sleep", "wake", "done", "pet", "trick", "hatOn", "hatOff", "spin"];
  const pack: MascotPackSource = {
    format: 1,
    size: [4, 6],
    peek: 2,
    palette: { a: "#fff", b: "#000" },
    sprites: {
      "body.a": { rows: ["aaaa"] },
      "hat.on": { y: -1, rows: ["bbbb"] },
      "hat.spin": { y: -1, rows: ["b..b"] },
      "scarf.on": { y: 3, rows: ["bbbb"] },
      ...Object.fromEntries(names.map(name => [`${name}.m`, { rows: ["b"] }])),
    },
    clips: {
      ...Object.fromEntries(names.map(name => [name, mark(name)])),
      idle: mark("idle", 4),
      enter: [...mark("enter", 1, { dy: 6 }), ...mark("enter", 1)],
      exit: [...mark("exit", 3), ...mark("exit", 3, { dy: 6 })],
      done: mark("done", 3, { bob: [1, 2] }),
      spin: [{ draw: ["body.a", "spin.m", "hat.spin"], ticks: 2, gear: false }],
    },
    on: { idle: "idle", enter: "enter", exit: "exit", work: "work", done: "done", pet: "pet", trick: "trick" },
    gear: {
      rain: { wear: ["hat.on"], on: "hatOn", off: "hatOff", idle: "spin", cover: [-1, 5, -2] },
      snow: { wear: [{ draw: ["scarf.on"], ticks: 2 }, { draw: [{ sprite: "scarf.on", dx: 1 }], ticks: 2 }] },
    },
  };
  patch(pack);
  return pack;
}

const pack = compileMascotPack(source());
const playing = (view: MascotView) => view.draw.find(layer => layer.slot !== "body" && layer.slot !== "hat" && layer.slot !== "scarf")?.slot;
const slots = (view: MascotView) => view.draw.map(layer => layer.slot);

function stage(random = () => 0) {
  const item = new MascotStage(random);
  item.setBounds(100, 300, 240);
  return item;
}

function run(item: MascotStage, ticks: number) {
  const seen: (string | undefined)[][] = [];
  for (let i = 0; i < ticks; i++) {
    item.tick();
    seen.push(item.views().map(playing));
  }
  return seen;
}

function live(key = "claude", use = pack) {
  const item = stage();
  item.setPack(key, use);
  run(item, 3);
  return item;
}

describe("mascot stage", () => {
  it("brings a mascot up from behind the rim and settles into idle", () => {
    const item = stage();
    item.setPack("claude", pack);
    expect(item.views()).toEqual([]);
    item.tick();
    expect(item.views()[0]).toMatchObject({ x: 240, dy: 6, flip: false });
    expect(run(item, 2).flat()).toEqual(["enter", "idle"]);
    expect(item.tick()).toBe(false);
  });

  it("swaps mascots when the harness changes: one leaves while the other arrives beside it", () => {
    const item = live();
    const other = compileMascotPack(source(next => { next.size = [6, 6]; }));
    item.setPack("codex", other);
    item.tick();
    expect(item.views().map(playing)).toEqual(["exit"]);
    const seen = run(item, 8);
    expect(seen.some(frame => frame.includes("exit") && frame.includes("enter"))).toBe(true);
    expect(seen.at(-1)).toEqual(["idle"]);
    const [arrived] = item.views();
    expect(arrived.pack).toBe(other);
    expect(Math.abs(arrived.x - 240)).toBeGreaterThanOrEqual(other.width * other.cell);
  });

  it("keeps the mascot in place when the same harness is set again and leaves the stage empty without a pack", () => {
    const item = live();
    item.setPack("claude", pack);
    expect(run(item, 1).flat()).toEqual(["idle"]);
    item.setPack("plugin.none", null);
    run(item, 7);
    expect(item.views()).toEqual([]);
  });

  it("puts weather gear on with its clip, keeps it over every frame and takes it off again", () => {
    const item = live();
    item.setWeather("rain");
    expect(run(item, 2).flat()).toEqual(["hatOn", "hatOn"]);
    expect(slots(item.views()[0])).not.toContain("hat");
    run(item, 1);
    expect(slots(item.views()[0])).toEqual(["body", "idle", "hat"]);
    expect(item.cover()).toEqual({ left: 240 - 6 - 3, right: 240 - 6 + 15, top: 24 });

    item.setWeather("sunny");
    expect(run(item, 2).flat()).toEqual(["hatOff", "hatOff"]);
    run(item, 1);
    expect(slots(item.views()[0])).toEqual(["body", "idle"]);
    expect(item.cover()).toBeNull();
  });

  it("changes straight from one weather's gear to the next and animates looping gear", () => {
    const item = live();
    item.setWeather("rain");
    run(item, 3);
    item.setWeather("snow");
    run(item, 3);
    const scarf = () => item.views()[0].draw.find(layer => layer.slot === "scarf")?.dx;
    expect(slots(item.views()[0])).toEqual(["body", "idle", "scarf"]);
    const offsets = new Set<number | undefined>();
    for (let i = 0; i < 4; i++) {
      item.tick();
      offsets.add(scarf());
    }
    expect([...offsets].sort()).toEqual([0, 1]);
  });

  it("lets a frame hide the gear and shifts worn gear with the body", () => {
    const item = live("claude", compileMascotPack(source(next => { next.on.idle = ["spin"]; })));
    item.setWeather("rain");
    run(item, 3);
    expect(item.views()[0].draw.find(layer => layer.slot === "hat")?.runs).toHaveLength(2);
    expect(item.cover()).toBeNull();

    const other = live();
    other.setWeather("rain");
    run(other, 3);
    other.notify("done");
    other.tick();
    expect(other.views()[0].draw.find(layer => layer.slot === "hat")).toMatchObject({ dx: 1, dy: 2 });
  });

  it("works while the agent runs, reacts once to the outcome and returns to idle", () => {
    const item = live();
    item.setActivity("work");
    expect(run(item, 5).flat()).toEqual(Array(5).fill("work"));
    item.setActivity("idle");
    item.notify("done");
    expect(run(item, 4).flat()).toEqual(["done", "done", "done", "idle"]);
  });

  it("finishes a reaction before starting the next and ignores events the pack does not bind", () => {
    const item = live();
    item.notify("pet");
    item.tick();
    item.notify("trick");
    item.notify("error");
    expect(run(item, 4).flat()).toEqual(["pet", "trick", "trick", "idle"]);
  });

  it("only glances at typing while idle", () => {
    const item = live("claude", compileMascotPack(source(next => { next.on.type = "yawn"; })));
    item.setActivity("work");
    item.tick();
    item.notify("type");
    expect(run(item, 3).flat()).toEqual(["work", "work", "work"]);
    item.setActivity("idle");
    item.tick();
    item.notify("type");
    expect(run(item, 1).flat()).toEqual(["yawn"]);
  });

  it("ducks behind the rim without its gear while the space above the composer is taken", () => {
    const item = live();
    item.setWeather("rain");
    run(item, 3);
    item.setDucking(true);
    run(item, 3);
    expect(item.views()[0].dy).toBe(4);
    expect(slots(item.views()[0])).not.toContain("hat");
    expect(item.cover()).toBeNull();
    expect(item.body()).toMatchObject({ top: 6 });
    item.setDucking(false);
    run(item, 3);
    expect(item.views()[0].dy).toBe(0);
    expect(slots(item.views()[0])).toContain("hat");
  });

  it("steps up onto whatever is stacked on the composer and keeps its cover above it", () => {
    const item = live();
    item.setWeather("rain");
    run(item, 3);
    item.setLift(38);
    const heights = Array.from({ length: 8 }, () => (item.tick(), item.lift));
    expect(heights).toEqual([6, 12, 18, 24, 30, 36, 38, 38]);
    expect(item.cover()).toMatchObject({ top: 24 + 38 });
    item.setLift(0);
    item.settle();
    expect(item.lift).toBe(0);
  });

  it("snaps lift before an entering mascot becomes visible so it rises directly from the perch", () => {
    const item = stage();
    item.setPack("claude", pack);
    item.setLift(36);
    expect(item.lift).toBe(36);
    item.tick();
    expect(item.views()).toHaveLength(1);
    expect(item.lift).toBe(36);
  });

  it("strolls along the rim within its bounds, facing the way it walks", () => {
    const rolls = [0, 0, 0, 0.5];
    const item = stage(() => rolls.shift() ?? 0.99);
    item.setPack("claude", compileMascotPack(source(next => { next.on.walk = "walk"; })));
    const seen = run(item, 60);
    const walked = seen.filter(frame => frame[0] === "walk").length;
    expect(walked).toBeGreaterThan(30);
    expect(item.views()[0]).toMatchObject({ x: 100, flip: true });
    expect(seen.at(-1)).toEqual(["idle"]);
  });

  it("falls asleep after a long quiet spell and wakes for the next event", () => {
    const item = live("claude", compileMascotPack(source(next => { next.on.sleep = "sleep"; next.on.wake = "wake"; })));
    expect(run(item, 1510).at(-1)).toEqual(["sleep"]);
    item.notify("pet");
    expect(run(item, 5).flat()).toEqual(["wake", "wake", "pet", "pet", "idle"]);
  });

  it("settles instantly for reduced motion", () => {
    const item = stage();
    item.setPack("claude", pack);
    item.setWeather("rain");
    item.setPack("codex", pack);
    item.settle();
    expect(item.views()).toHaveLength(1);
    expect(item.views()[0]).toMatchObject({ dy: 0 });
    expect(slots(item.views()[0])).toEqual(["body", "idle", "hat"]);
  });
});
