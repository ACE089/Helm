import type { MascotFrameSource, MascotPackSource } from "../types";
import { arc, at, bare, f, PROP_COLORS, PROPS, rows, shake, times } from "./kit";

const FUR = "############";
const umbrella = (canopy: string, lift = 0) => [at(`canopy.${canopy}`, -1, -10 + lift), at("shaft.long", -1, -10 + lift)];
const low = { bob: [0, 2] as [number, number] };
const yarn = (dx = 0) => [at("yarn.ball", dx), at("thread.loose", dx)];
const lick = [f(["@stand", "eyes.shut", "paw.lick"], 3), f(["@stand", "eyes.shut", at("paw.lick", 0, -1)], 3)];

const shadesOn: MascotFrameSource[] = [
  f(["@stand", "eyes.shut", "ears.flat"], 4),
  f(["@stand", "eyes.shut", "tail.puff", at("specs.pair", 9, 2, { back: true })], 2),
  f(["@stand", "tail.puff", at("specs.pair", 7, -3)], 2),
  f(["@stand", "tail.puff", at("specs.pair", 3, -1)], 2),
  f(["@stand", "eyes.shades", at("spark.big", 12, 1)], 4),
];
const shadesOff: MascotFrameSource[] = [
  f(["@stand", "tail.puff", "eyes.shades"], 2),
  f(["@stand", "tail.puff", at("specs.pair", 3, -1)], 2),
  f(["@stand", "tail.puff", "eyes.shut", at("specs.pair", 7, -3)], 2),
  f(["@stand", "eyes.shut", at("specs.pair", 9, 2, { back: true })], 2),
  f(["@stand", "eyes.shut"], 3),
];

export const cat: MascotPackSource = {
  format: 1,
  name: "Gem",
  size: [16, 10],
  peek: 6,
  palette: {
    ...PROP_COLORS,
    "#": "#947fd6", s: "#735eb5", o: "#141413", U: "#f6c443", V: "#fff6dc", y: "#f2708f", x: "#c94f70",
  },
  sprites: {
    ...PROPS,
    "body.stand": { x: 2, y: 1, rows: rows(FUR, 7) },
    "body.tall": { x: 2, y: 0, rows: rows(FUR, 8) },
    "body.squash": { x: 1, y: 3, rows: rows("##############", 6) },
    "ears.up": { x: 2, y: -1, rows: ["#..........#", "##........##"] },
    "ears.flat": { x: 1, y: 0, rows: ["##..........##"] },
    "ears.twitch": { x: 2, y: -1, rows: ["#...........#", "##........##."] },
    "eyes.open": { x: 4, y: 3, rows: rows("o......o", 2) },
    "eyes.shut": { x: 3, y: 4, rows: ["oo......oo"] },
    "eyes.happy": { x: 3, y: 3, rows: [".o......o.", "o.o....o.o"] },
    "eyes.sad": { x: 3, y: 3, rows: [".o......o.", "o........o"] },
    "eyes.wide": { x: 3, y: 3, rows: rows("oo......oo", 2) },
    "eyes.shades": { x: 3, y: 3, rows: ["GKKKKKKGKK", "KKK....KKK"] },
    "specs.pair": { x: 3, y: 3, rows: ["GKKKKKKGKK", "KKK....KKK"] },
    "legs.stand": { x: 3, y: 8, rows: rows("#.#....#.#", 2) },
    "legs.short": { x: 3, y: 9, rows: ["#.#....#.#"] },
    "legs.walkA": { x: 3, y: 8, rows: ["#.#....#.#", "#......#.."] },
    "legs.walkB": { x: 3, y: 8, rows: ["#.#....#.#", "..#......#"] },
    "legs.none": { rows: [] },
    "paw.lick": { x: 7, y: 5, rows: ["ss", "ss"] },
    "paw.reach": { x: -1, y: 7, rows: ["sss", "..s"] },
    "tail.up": { x: 14, y: 3, rows: [".s", ".#", ".#", "##"] },
    "tail.sway": { x: 14, y: 3, rows: ["..s", ".#.", ".#.", "##."] },
    "tail.puff": { x: 14, y: 2, rows: [".ss", ".##", ".##", ".##", "##."] },
    "tail.droop": { x: 14, y: 6, rows: ["##.", ".#.", ".#s"] },
    "tail.curl": { x: 6, y: 9, rows: ["sssssssss"] },
    "scarf.a": { x: 2, y: 6, rows: ["RRDRRRDRRRDR", "..........RR", "...........R"] },
    "scarf.b": { x: 2, y: 6, rows: ["RRDRRRDRRRDR", "..........RRR", "............RR"] },
    "scarf.half": { x: 2, y: 6, rows: ["......DRRRDR", "..........RR"] },
    "yarn.ball": { x: -6, y: 6, rows: [".yy.", "yxyy", "yyxy", ".yy."] },
    "thread.loose": { x: -2, y: 9, rows: ["yy"] },
    "flake.one": { rows: ["E"] },
  },
  poses: {
    stand: ["tail.up", "legs.stand", "body.stand", "ears.up", "eyes.open"],
    squash: ["tail.up", "legs.short", "body.squash", at("ears.up", 0, 2), at("eyes.open", 0, 2)],
    tall: ["tail.puff", "legs.stand", "body.tall", at("ears.up", 0, -1), at("eyes.shut", 0, -1)],
    loaf: ["legs.none", at("body.stand", 0, 2), "tail.curl", at("ears.up", 0, 2), at("eyes.shut", 0, 2)],
    cheer: ["@stand", "tail.puff", "eyes.happy"],
    desk: ["@stand", at("eyes.open", 0, 1), at("laptop.lid", 4, 5)],
    sulk: ["@stand", "ears.flat", "eyes.sad", "tail.droop"],
  },
  clips: {
    idle: [
      f("@stand", 24), f(["@stand", "eyes.shut"]), f("@stand", 14), f(["@stand", "tail.sway"], 8),
      f("@stand", 10), f(["@stand", "tail.sway"], 8), f(["@stand", "eyes.shut"]), f("@stand", 14),
    ],
    twitch: [f("@stand", 6), f(["@stand", "ears.twitch"], 2), f("@stand", 3), f(["@stand", "ears.twitch"], 2), f("@stand", 8)],
    look: [
      f("@stand", 4), f(["@stand", at("eyes.open", -1), "tail.sway"], 12), f("@stand", 3),
      f(["@stand", at("eyes.open", 1)], 12), f("@stand", 4),
    ],
    groom: [f("@stand", 3), ...times(3, lick), f(["@stand", "eyes.happy"], 5)],
    stretch: [f(["@stand", "eyes.shut"], 3), f("@tall", 9, { bob: [0, -1] }), f(["@squash", at("eyes.shut", 0, 2)], 2, low), f("@stand", 4)],
    loaf: [
      f(["@squash", at("eyes.shut", 0, 2)], 2, low), f("@loaf", 30, low), f(["@loaf", at("eyes.open", 0, 2)], 12, low),
      f("@loaf", 30, low), f(["@squash", at("eyes.open", 0, 2)], 2, low),
    ],
    walk: [f(["@stand", "legs.walkA"], 2), f(["@stand", "legs.walkB", "tail.sway"], 2)],
    enter: [
      ...arc(["@tall", at("eyes.wide", 0, -1)], [12, 6, 1, -3, -5, -5, -3, 0], { bob: [0, -1] }),
      f(["@squash", at("eyes.shut", 0, 2), "tail.puff"], 2, low),
      f(["@stand", "tail.puff"], 3), f(["@stand", "ears.twitch"], 2), f("@cheer", 5), f("@stand", 2),
    ],
    exit: [
      f(["@stand", at("eyes.open", 1)], 4),
      ...shake(["@squash", at("eyes.open", 1, 2), "tail.puff"], 2, low),
      ...arc(["@tall", at("eyes.wide", 0, -1)], [[2, -3], [4, -5], [6, -5], [8, -2], [9, 4], [10, 12]], { bob: [0, -1] }),
    ],
    type: times(8, [f(["@desk", "legs.walkA"], 2), f(["@desk", "legs.walkB", "tail.sway"], 2)]),
    think: [
      f(["@desk", at("eyes.open", 0, -1), "tail.sway", at("dots.one", 14, -3)], 4),
      f(["@desk", at("eyes.open", 0, -1), at("dots.two", 14, -3)], 4),
      f(["@desk", at("eyes.open", 0, -1), "tail.sway", at("dots.three", 14, -3)], 8),
    ],
    done: [
      f("@squash", 2, low),
      ...arc("@cheer", [-3, -5, -5, -3]),
      f(["@squash", at("eyes.happy", 0, 2), "tail.puff"], 2, low),
      f(["@cheer", at("spark.big", -3, -3), at("glint.dot", 18, -3)], 3),
      f(["@cheer", "tail.up", at("spark.big", 17, -4), at("glint.dot", -2, 0)], 3),
      f("@cheer", 6),
    ],
    error: [
      ...shake(["@sulk", at("sweat.drop", 14, -2)]),
      f(["@sulk", at("sweat.drop", 14, -1)], 14), f("@stand", 2),
    ],
    send: [f(["@stand", "ears.twitch", "tail.puff"], 3), f("@cheer", 4), f("@stand", 2)],
    glance: [f(["@stand", at("eyes.open", 0, 1), "tail.sway"], 14)],
    pet: [
      f(["@squash", at("eyes.happy", 0, 2)], 3, low),
      f(["@cheer", at("heart.full", 5, -6)], 3),
      f(["@squash", at("eyes.happy", 0, 2), "tail.puff", at("heart.full", 5, -7)], 3, low),
      f(["@cheer", "tail.up", at("heart.full", 5, -8)], 4),
    ],
    hunt: [
      f(["@stand", "eyes.wide", "ears.twitch", at("laser.dot", 20, 8)], 4),
      f(["@stand", at("eyes.wide", 1), at("laser.dot", 21, 9)], 4),
      ...shake(["@squash", at("eyes.wide", 1, 2), "tail.puff", at("laser.dot", 21, 9)], 2, low),
      ...arc(["@tall", at("eyes.wide", 0, -1), at("laser.dot", 18, 9)], [[2, -3], [4, -4], [5, -1]], { bob: [0, -1] }),
      f(["@squash", at("eyes.wide", -1, 2), "tail.puff", at("laser.dot", -13, 9)], 3, { ...low, dx: 5 }),
      f(["@stand", at("eyes.wide", -1), "tail.sway", at("laser.dot", -11, 8)], 4, { dx: 5 }),
      ...arc(["@tall", at("eyes.wide", 0, -1), at("laser.dot", -7, 9)], [[3, -3], [1, -4], [-1, -1]], { bob: [0, -1] }),
      f(["@squash", at("eyes.wide", 0, 2), "tail.puff"], 3, { ...low, dx: -1 }),
      f(["@stand", at("eyes.open", -1), at("ask.mark", 14, -6)], 5, { dx: -1 }),
      f(["@stand", at("eyes.open", 1), at("ask.mark", 14, -6)], 5),
      ...times(2, lick),
    ],
    sleep: [
      f("@loaf", 6, low), f(["@loaf", at("zed.small", 14, -1)], 6, low),
      f(["@loaf", at("zed.small", 16, -4)], 6, low), f(["@loaf", at("zed.big", 17, -9)], 8, low),
    ],
    wake: [f(["@loaf", at("eyes.open", 0, 2)], 4, low), f("@tall", 7, { bob: [0, -1] }), f("@stand", 2)],
    umbrellaUp: [
      f(["@stand", at("eyes.open", 0, -1)], 4),
      ...shake(["@stand", "ears.flat", "eyes.shut", "tail.puff"], 2),
      f(["@stand", "ears.flat", ...umbrella("shut")], 2),
      f(["@stand", ...umbrella("half")], 2),
      f(["@cheer", "tail.up", ...umbrella("open")], 4),
    ],
    umbrellaDown: [
      f(["@stand", ...umbrella("open")], 2), f(["@stand", ...umbrella("half")], 2), f(["@stand", ...umbrella("shut")], 2),
      ...shake(["@stand", "eyes.shut", "tail.puff"], 2),
    ],
    umbrellaTwirl: bare(times(4, [f(["@cheer", "tail.up", ...umbrella("spin")], 2), f(["@cheer", "tail.sway", ...umbrella("open")], 2)])),
    puddle: [
      f(["@stand", at("eyes.open", -1, 1)], 6),
      f(["@stand", at("eyes.open", -1, 1), "paw.reach"], 3),
      ...shake(["@stand", "ears.flat", "eyes.shut", "tail.puff"], 2),
      f(["@stand", "ears.flat", "eyes.sad"], 6),
    ],
    shadesOn,
    shadesOff,
    shadesBreak: bare([...shadesOff, f("@stand", 20), f(["@stand", "eyes.shut"]), f(["@stand", "tail.sway"], 18), ...shadesOn]),
    sunbath: [
      f(["@squash", at("eyes.shut", 0, 2)], 2, low), f("@loaf", 64, low), f(["@squash", at("eyes.shut", 0, 2)], 2, low),
    ],
    scarfOn: [
      ...shake(["@stand", "ears.flat", "eyes.sad"]),
      f(["@stand", "tail.puff", "scarf.half"], 3),
      f(["@cheer", "tail.up", "scarf.a"], 4),
    ],
    scarfOff: [f(["@stand", "tail.puff", "scarf.half"], 3), f("@stand", 2)],
    flake: [
      ...Array.from({ length: 5 }, (_, i) => f(["@stand", at("eyes.open", -1, -1), at("flake.one", -2 + (i % 2), -4 + i * 2)], 2)),
      f(["@stand", at("eyes.wide", -1), "paw.reach", at("flake.one", -1, 6)], 2),
      f(["@stand", "eyes.happy", "paw.reach", "tail.puff"], 4),
      ...lick, f("@stand", 3),
    ],
    shiver: [
      ...shake(["@stand", "ears.flat", "eyes.shut"], 4),
      f(["@stand", at("breath.puff", 16, 3)], 3), f(["@stand", at("breath.puff", 18, 2)], 3), f("@stand", 3),
    ],
    yarnIn: [
      f(["@stand", at("eyes.open", -1), ...yarn(-8)], 2), f(["@stand", at("eyes.wide", -1), ...yarn(-5)], 2),
      f(["@stand", at("eyes.wide", -1), "tail.puff", ...yarn(-2)], 2), f(["@cheer", ...yarn()], 4),
    ],
    yarnOut: [
      f(["@stand", "paw.reach", at("eyes.open", -1), ...yarn()], 2), f(["@stand", at("eyes.open", -1), ...yarn(-3)], 2),
      f(["@stand", at("eyes.open", -1), ...yarn(-7)], 2), f(["@stand", at("eyes.open", -1), ...yarn(-11)], 2), f("@stand", 3),
    ],
    yarnBat: bare([
      f(["@stand", at("eyes.wide", -1), "tail.sway", ...yarn()], 4),
      ...times(3, [
        f(["@stand", at("eyes.wide", -1), "paw.reach", "tail.puff", ...yarn(-1)], 2),
        f(["@stand", at("eyes.wide", -1), ...yarn(-3)], 2),
        f(["@stand", at("eyes.open", -1), "tail.sway", ...yarn(-1)], 2),
      ]),
      f(["@cheer", ...yarn()], 4),
    ]),
    cloudGaze: [
      ...Array.from({ length: 12 }, (_, i) =>
        f(["@stand", at("eyes.open", i < 4 ? -1 : i < 8 ? 0 : 1, -1), i % 4 < 2 ? "tail.up" : "tail.sway", at("cloud.puff", -10 + i * 3, -8)], 3)),
      f("@stand", 4),
    ],
  },
  on: {
    idle: [{ clip: "idle", weight: 6 }, "look", "twitch", "groom", "stretch", "loaf"],
    walk: "walk",
    enter: "enter",
    exit: "exit",
    work: [{ clip: "type", weight: 4 }, "think"],
    sleep: "sleep",
    wake: "wake",
    send: "send",
    type: "glance",
    done: "done",
    error: "error",
    pet: "pet",
    trick: "hunt",
  },
  gear: {
    rain: { wear: umbrella("open"), on: "umbrellaUp", off: "umbrellaDown", idle: ["umbrellaTwirl", "puddle"], cover: [-1, 17, -9] },
    sunny: { wear: ["eyes.shades"], on: "shadesOn", off: "shadesOff", idle: [{ clip: "shadesBreak", weight: 2 }, "sunbath"] },
    snow: { wear: [f("scarf.a", 6), f("scarf.b", 6)], on: "scarfOn", off: "scarfOff", idle: ["flake", "shiver"] },
    cloudy: { wear: yarn(), on: "yarnIn", off: "yarnOut", idle: [{ clip: "yarnBat", weight: 2 }, "cloudGaze", "loaf"] },
  },
};
