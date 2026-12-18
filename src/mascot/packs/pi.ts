import type { MascotFrameSource, MascotPackSource } from "../types";
import { arc, at, bare, f, PROP_COLORS, PROPS, rows, shake, times } from "./kit";

const BAR = [".############.", ".############.", "#############.", "#############."];
const LEG = ".##....##.";
const umbrella = (canopy: string, lift = 0) => [at(`canopy.${canopy}`, -2, -8 + lift), at("shaft.long", -2, -8 + lift)];
const low = { bob: [0, 2] as [number, number] };
const sit = { bob: [0, 6] as [number, number] };
const kite = (shape: string, dx = 0, dy = 0) => [at(`kite.${shape}`, dx, dy), at("string.line", dx, dy)];
const digits = ["3", "1", "4", "1", "5", "9"];

const shadesOn: MascotFrameSource[] = [
  f(["@stand", "eyes.shut"], 4),
  f(["@stand", "eyes.shut", at("specs.pair", 9, 4, { back: true })], 2),
  f(["@stand", at("specs.pair", 7, -3)], 2),
  f(["@stand", at("specs.pair", 3, -2)], 2),
  f(["@stand", "eyes.shades", at("spark.big", 10, -1)], 4),
];
const shadesOff: MascotFrameSource[] = [
  f(["@stand", "eyes.shades"], 2),
  f(["@stand", at("specs.pair", 3, -2)], 2),
  f(["@stand", "eyes.shut", at("specs.pair", 7, -3)], 2),
  f(["@stand", "eyes.shut", at("specs.pair", 9, 4, { back: true })], 2),
  f(["@stand", "eyes.shut"], 3),
];

export const pi: MascotPackSource = {
  format: 1,
  name: "Pip",
  size: [14, 10],
  peek: 4,
  palette: {
    ...PROP_COLORS,
    "#": "#f2b632", s: "#c98a1e", o: "#2a1f0d", w: "#fff3c4", U: "#2bb3a3", V: "#f3fbf8",
  },
  themes: { light: { w: "#a8700f" } },
  sprites: {
    ...PROPS,
    "bar.full": { x: 0, y: 0, rows: [...BAR.slice(0, 1).map(row => row.slice(0, 13) + "#"), ...BAR.slice(1)] },
    "bar.start": { x: 0, y: 0, rows: [".####", ".####", "#####", "#####"] },
    "bar.half": { x: 0, y: 0, rows: [".########", ".########", "#########", "#########"] },
    "legs.stand": { x: 2, y: 4, rows: [...rows(LEG, 5), "###....###"] },
    "legs.short": { x: 2, y: 6, rows: [...rows(LEG, 3), "###....###"] },
    "legs.long": { x: 2, y: 3, rows: [...rows(LEG, 6), "###....###"] },
    "legs.walkA": { x: 2, y: 4, rows: [...rows(LEG, 4), "###....##.", ".......###"] },
    "legs.walkB": { x: 2, y: 4, rows: [...rows(LEG, 4), ".##....###", "###......."] },
    "legs.left3": { x: 2, y: 4, rows: rows(".##", 3) },
    "legs.left": { x: 2, y: 4, rows: [...rows(".##", 5), "###"] },
    "legs.right3": { x: 2, y: 4, rows: [...rows(LEG, 3), ...rows(".##", 2), "###"] },
    "legs.none": { rows: [] },
    "eyes.open": { x: 4, y: 1, rows: rows("o....o", 2) },
    "eyes.shut": { x: 3, y: 2, rows: ["oo....oo"] },
    "eyes.happy": { x: 3, y: 1, rows: [".o....o.", "o.o..o.o"] },
    "eyes.sad": { x: 3, y: 1, rows: [".o....o.", "o......o"] },
    "eyes.wide": { x: 3, y: 1, rows: rows("oo....oo", 2) },
    "eyes.shades": { x: 3, y: 1, rows: ["GKKKKGKK", "KKK..KKK"] },
    "specs.pair": { x: 3, y: 1, rows: ["GKKKKGKK", "KKK..KKK"] },
    "digit.3": { rows: ["www", "..w", ".ww", "..w", "www"] },
    "digit.1": { rows: [".w.", "ww.", ".w.", ".w.", "www"] },
    "digit.4": { rows: ["w.w", "w.w", "www", "..w", "..w"] },
    "digit.5": { rows: ["www", "w..", "www", "..w", "www"] },
    "digit.9": { rows: ["www", "w.w", "www", "..w", "www"] },
    "three.glyph": { rows: ["www", "..w", ".ww", "..w", "www"] },
    "point.glyph": { y: 4, rows: ["w"] },
    "one.glyph": { rows: [".w.", "ww.", ".w.", ".w.", "www"] },
    "four.glyph": { rows: ["w.w", "w.w", "www", "..w", "..w"] },
    "scarf.a": { x: 2, y: 4, rows: ["RDRRRDRRRD", "........RR", ".........R"] },
    "scarf.b": { x: 2, y: 4, rows: ["RDRRRDRRRD", "........RRR", "..........RR"] },
    "scarf.half": { x: 2, y: 4, rows: ["....RDRRRD", "........RR"] },
    "snow.cap": { x: 3, y: -2, rows: ["..EEEE..", "EEEEEEEE"] },
    "snow.fly": { x: -3, y: -4, rows: ["E....E........E...E", "...E......E.........", "E.......E.......E..E"] },
    "kite.a": { x: 17, y: -12, rows: ["..R..", ".RRY.", "RRYYY", ".RYY.", "..Y..", "..Z..", ".T...", "..Z.."] },
    "kite.b": { x: 18, y: -12, rows: ["..R..", ".RRY.", "RRYYY", ".RYY.", "..Y..", ".Z...", "..T..", ".Z..."] },
    "kite.small": { x: 14, y: -5, rows: [".R.", "RYY", ".Y."] },
    "string.line": { x: 13, y: -7, rows: ["......Z", ".....Z.", "....Z..", "...Z...", "..Z....", ".Z.....", "Z......", "Z......"] },
  },
  poses: {
    stand: ["legs.stand", "bar.full", "eyes.open"],
    squash: ["legs.short", at("bar.full", 0, 2), at("eyes.open", 0, 2)],
    tall: ["legs.long", at("bar.full", 0, -1), at("eyes.open", 0, -1)],
    sit: ["legs.none", at("bar.full", 0, 6), at("eyes.shut", 0, 6)],
    cheer: ["@stand", "eyes.happy"],
    desk: ["@stand", at("eyes.open", 0, 1), at("laptop.lid", 3, 5)],
  },
  clips: {
    idle: [
      f("@stand", 28), f(["@stand", "eyes.shut"]), f("@stand", 30), f(["@stand", "eyes.shut"]),
      f("@stand", 3), f(["@stand", "eyes.shut"]), f("@stand", 16),
    ],
    look: [
      f("@stand", 4), f(["@stand", at("eyes.open", -1)], 12), f("@stand", 3),
      f(["@stand", at("eyes.open", 1)], 12), f("@stand", 4),
    ],
    tap: [...times(4, [f(["@stand", "legs.walkA"], 2), f("@stand", 2)]), f("@stand", 4)],
    count: [
      ...digits.flatMap((digit, i) => [
        f(["@stand", at("eyes.open", 0, -1), at(`digit.${digit}`, 5, -7)], 3),
        f(["@stand", at("eyes.open", i % 2 ? 1 : -1, -1), at(`digit.${digit}`, 5, -9)], 2),
      ]),
      f(["@stand", "eyes.happy"], 5),
    ],
    stretch: [f(["@stand", "eyes.shut"], 3), f(["@tall", at("eyes.shut", 0, -1)], 9, { bob: [0, -1] }), f(["@squash", at("eyes.shut", 0, 2)], 2, low), f("@stand", 4)],
    walk: [f(["@stand", "legs.walkA"], 2), f(["@stand", "legs.walkB"], 2)],
    enter: [
      f(["bar.start", at("glint.dot", 5, 1)], 2), f(["bar.half", at("glint.dot", 9, 1)], 2), f(["bar.full", at("glint.dot", 14, 1)], 2),
      f(["bar.full", "legs.left3", at("glint.dot", 3, 7)], 2), f(["bar.full", "legs.left", at("glint.dot", 1, 9)], 2),
      f(["bar.full", "legs.right3", at("glint.dot", 10, 7)], 2), f(["bar.full", "legs.stand", at("glint.dot", 12, 9)], 2),
      f(["@stand", "eyes.shut"], 2), f(["@stand", "eyes.wide"], 3),
      ...arc("@cheer", [-2, -3, -2]),
      f(["@squash", at("eyes.happy", 0, 2)], 2, low), f("@cheer", 4), f("@stand", 2),
    ],
    exit: [
      f("@cheer", 3), f(["@squash", at("eyes.happy", 0, 2)], 2, low),
      f(["bar.full", "legs.stand", "eyes.shut"], 2), f(["bar.full", "legs.right3"], 2), f(["bar.full", "legs.left"], 2),
      f(["bar.full", "legs.left3"], 2), f("bar.full", 2), f("bar.half", 2), f("bar.start", 2),
      f(at("glint.dot", 1, 1), 2),
    ],
    type: times(4, [
      f(["@desk", at("digit.3", 5, -7)], 2), f(["@desk", "legs.walkA", at("digit.1", 5, -7)], 2),
      f(["@desk", at("digit.4", 5, -7)], 2), f(["@desk", "legs.walkB", at("digit.1", 5, -7)], 2),
    ]),
    think: [
      f(["@desk", at("eyes.open", 0, -1), at("dots.one", 12, -4)], 4),
      f(["@desk", at("eyes.open", 0, -1), at("dots.two", 12, -4)], 4),
      f(["@desk", at("eyes.open", 0, -1), at("dots.three", 12, -4)], 8),
    ],
    done: [
      f("@squash", 2, low),
      ...arc("@cheer", [-3, -5, -5, -3]),
      f(["@squash", at("eyes.happy", 0, 2)], 2, low),
      f(["@cheer", at("check.mark", 5, -7), at("glint.dot", -3, -2)], 3),
      f(["@cheer", at("check.mark", 5, -8), at("spark.big", 14, -5)], 3),
      f(["@cheer", at("check.mark", 5, -8)], 6),
    ],
    error: [
      ...shake(["@stand", "eyes.sad", "legs.walkA", at("ask.mark", 6, -7)]),
      f(["@stand", "eyes.sad", at("ask.mark", 6, -7), at("sweat.drop", 13, -3)], 14), f("@stand", 2),
    ],
    send: [...arc("@cheer", [-1, -2, -1]), f("@cheer", 3), f("@stand", 2)],
    glance: [f(["@stand", at("eyes.open", 0, 1)], 14)],
    pet: [
      f(["@squash", at("eyes.happy", 0, 2)], 3, low),
      f(["@cheer", at("heart.full", 4, -6)], 3),
      f(["@squash", at("eyes.happy", 0, 2), at("heart.full", 4, -7)], 3, low),
      f(["@cheer", at("heart.full", 4, -8)], 4),
    ],
    recite: [
      f(["@stand", "eyes.shut"], 3),
      f(["@tall", at("three.glyph", -1, -8)], 3, { bob: [0, -1] }),
      f(["@stand", at("three.glyph", -1, -8), at("point.glyph", 3, -8)], 2),
      f(["@tall", at("three.glyph", -1, -8), at("point.glyph", 3, -8), at("one.glyph", 5, -8)], 3, { bob: [0, -1] }),
      f(["@stand", at("three.glyph", -1, -8), at("point.glyph", 3, -8), at("one.glyph", 5, -8)], 2),
      f(["@tall", "eyes.happy", at("three.glyph", -1, -8), at("point.glyph", 3, -8), at("one.glyph", 5, -8), at("four.glyph", 9, -8)], 3, { bob: [0, -1] }),
      ...times(2, [
        f(["@cheer", at("three.glyph", -1, -9), at("point.glyph", 3, -8), at("one.glyph", 5, -9), at("four.glyph", 9, -8), at("spark.big", 14, -10)], 3),
        f(["@cheer", at("three.glyph", -1, -8), at("point.glyph", 3, -9), at("one.glyph", 5, -8), at("four.glyph", 9, -9), at("spark.big", -5, -9)], 3),
      ]),
      ...arc("@cheer", [-2, -4, -2]), f("@cheer", 4),
    ],
    sleep: [
      f("@sit", 6, sit), f(["@sit", at("zed.small", 12, 2)], 6, sit),
      f(["@sit", at("zed.small", 14, -1)], 6, sit), f(["@sit", at("zed.big", 15, -6)], 8, sit),
    ],
    wake: [f(["@sit", at("eyes.open", 0, 6)], 4, sit), f("@squash", 2, low), f(["@tall", at("eyes.shut", 0, -1)], 6, { bob: [0, -1] }), f("@stand", 2)],
    umbrellaUp: [
      f(["@stand", at("eyes.open", 0, -1)], 4),
      ...shake(["@stand", "eyes.shut"], 2),
      f(["@stand", ...umbrella("shut")], 2), f(["@stand", ...umbrella("half")], 2),
      f(["@cheer", ...umbrella("open")], 4),
    ],
    umbrellaDown: [
      f(["@stand", ...umbrella("open")], 2), f(["@stand", ...umbrella("half")], 2), f(["@stand", ...umbrella("shut")], 2),
      ...shake(["@stand", "eyes.shut"], 2),
    ],
    umbrellaTwirl: bare(times(4, [f(["@cheer", ...umbrella("spin")], 2), f(["@cheer", "legs.walkA", ...umbrella("open")], 2)])),
    splash: [
      ...times(3, [
        f(["@squash", at("eyes.happy", 0, 2)], 2, low),
        ...arc("@cheer", [-2, -3, -1]),
        f(["@squash", at("eyes.happy", 0, 2), at("sweat.drop", -2, 6), at("glint.dot", 15, 8)], 2, low),
      ]),
      f("@cheer", 4),
    ],
    shadesOn,
    shadesOff,
    shadesBreak: bare([...shadesOff, f("@stand", 22), f(["@stand", "eyes.shut"]), f("@stand", 20), ...shadesOn]),
    scarfOn: [
      ...shake(["@stand", "eyes.sad"]),
      f(["@stand", "scarf.half"], 3),
      f(["@cheer", "scarf.a"], 4),
    ],
    scarfOff: [f(["@stand", "scarf.half"], 3), f("@stand", 2)],
    snowCap: [
      f(["@stand", "snow.cap"], 30), f(["@stand", at("eyes.open", 0, -1), "snow.cap"], 6),
      ...shake(["@stand", "eyes.shut", "snow.fly"]),
      f("@cheer", 5),
    ],
    shiver: [
      ...shake(["@stand", "eyes.shut", "legs.walkA"], 4),
      f(["@stand", at("breath.puff", 14, 0)], 3), f(["@stand", at("breath.puff", 16, -1)], 3), f("@stand", 3),
    ],
    kiteUp: [
      f(["@stand", at("eyes.open", 1), "kite.small"], 3),
      f(["@stand", at("eyes.open", 1, -1), at("kite.small", 2, -3)], 2),
      f(["@stand", at("eyes.open", 1, -1), ...kite("a", -1, 2)], 2),
      f(["@cheer", ...kite("a")], 4),
    ],
    kiteDown: [
      f(["@stand", at("eyes.open", 1, -1), ...kite("a", -1, 2)], 2),
      f(["@stand", at("eyes.open", 1, -1), at("kite.small", 2, -3)], 2),
      f(["@stand", at("eyes.open", 1), "kite.small"], 3), f("@stand", 2),
    ],
    gust: bare([
      f(["@stand", at("eyes.open", 1, -1), ...kite("a")], 4),
      f(["@stand", at("eyes.wide", 1), ...kite("b", 1, -1)], 2, { dx: 1 }),
      f(["@tall", at("eyes.wide", 1, -1), "legs.walkA", ...kite("b", 2, -2)], 2, { dx: 2, dy: -1 }),
      f(["@stand", at("eyes.wide", 1), "legs.walkB", ...kite("a", 1, -1)], 2, { dx: 3 }),
      f(["@squash", at("eyes.shut", 0, 2), ...kite("a")], 2, { ...low, dx: 2 }),
      f(["@stand", "legs.walkA", ...kite("b")], 2, { dx: 1 }),
      f(["@cheer", ...kite("a")], 5),
    ]),
    cloudGaze: [
      ...Array.from({ length: 12 }, (_, i) =>
        f(["@stand", at("eyes.open", i < 4 ? -1 : i < 8 ? 0 : 1, -1), at("cloud.puff", -12 + i * 3, -8)], 3)),
      f("@stand", 4),
    ],
  },
  on: {
    idle: [{ clip: "idle", weight: 6 }, "look", "tap", "count", "stretch"],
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
    trick: "recite",
  },
  gear: {
    rain: { wear: umbrella("open"), on: "umbrellaUp", off: "umbrellaDown", idle: ["umbrellaTwirl", "splash"], cover: [-2, 16, -7] },
    sunny: { wear: ["eyes.shades"], on: "shadesOn", off: "shadesOff", idle: [{ clip: "shadesBreak", weight: 2 }] },
    snow: { wear: [f("scarf.a", 6), f("scarf.b", 6)], on: "scarfOn", off: "scarfOff", idle: ["snowCap", "shiver"] },
    cloudy: { wear: [f(kite("a"), 6), f(kite("b"), 6)], on: "kiteUp", off: "kiteDown", idle: [{ clip: "gust", weight: 2 }, "cloudGaze"] },
  },
};
