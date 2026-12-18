import type { MascotFrameSource, MascotPackSource } from "../types";
import { at, bare, f, PROP_COLORS, PROPS, rows, times } from "./kit";

const BODY = "############";
const umbrella = (canopy: string, lift = 0) => [at(`canopy.${canopy}`, -1, -8 + lift), at("shaft.long", -1, -8 + lift)];
const squash = { bob: [0, 2] as [number, number] };
const sit = { bob: [0, 3] as [number, number] };

const shadesOn: MascotFrameSource[] = [
  f(["@stand", "eyes.shut"], 4),
  f(["@stand", "eyes.shut", "arms.waveA", at("specs.pair", 9, 3, { back: true })], 2),
  f(["@stand", "arms.waveA", at("specs.pair", 8, -2)], 2),
  f(["@stand", "arms.waveA", at("specs.pair", 4, -1)], 2),
  f(["@stand", "arms.waveA", "eyes.shades"], 2),
  f(["@stand", "arms.up", "eyes.shades", at("spark.big", 12, 0)], 4),
];
const shadesOff: MascotFrameSource[] = [
  f(["@stand", "arms.waveA", "eyes.shades"], 2),
  f(["@stand", "arms.waveA", at("specs.pair", 4, -1)], 2),
  f(["@stand", "arms.waveA", "eyes.shut", at("specs.pair", 8, -2)], 2),
  f(["@stand", "arms.waveA", "eyes.shut", at("specs.pair", 9, 3, { back: true })], 2),
  f(["@stand", "eyes.shut"], 3),
];

export const clawd: MascotPackSource = {
  format: 1,
  name: "Clawd",
  size: [16, 10],
  peek: 5,
  palette: { ...PROP_COLORS, "#": "#d97757", s: "#b85f42", o: "#1f1915", U: "#3b82f6", V: "#f3ece0" },
  sprites: {
    ...PROPS,
    "body.stand": { x: 2, y: 0, rows: rows(BODY, 8) },
    "body.tall": { x: 2, y: -1, rows: rows(BODY, 9) },
    "body.squash": { x: 1, y: 2, rows: rows("##############", 7) },
    "body.sit": { x: 1, y: 4, rows: rows("##############", 6) },
    "body.lean": { x: 1, y: 0, rows: [...rows(BODY + ".", 3), ...rows("." + BODY, 5)] },
    "arms.rest": { x: 0, y: 4, rows: rows("##............##", 2) },
    "arms.up": { x: 0, y: 1, rows: [...rows("##............##", 2), ".#............#."] },
    "arms.reach": { x: 0, y: -2, rows: [...rows("##............##", 2), ...rows(".#............#.", 3)] },
    "arms.waveA": { x: 0, y: 1, rows: [...rows("..............##", 2), "..............#.", ...rows("##..............", 2)] },
    "arms.waveB": { x: 0, y: 0, rows: [...rows("...............##", 2), ...rows("..............#..", 2), ...rows("##...............", 2)] },
    "arms.typeA": { x: 0, y: 4, rows: ["..............##", "##............##", "##.............."] },
    "arms.typeB": { x: 0, y: 4, rows: ["##..............", "##............##", "..............##"] },
    "legs.stand": { x: 3, y: 8, rows: rows("#.#....#.#", 2) },
    "legs.walkA": { x: 3, y: 8, rows: ["#.#....#.#", "#......#.."] },
    "legs.walkB": { x: 3, y: 8, rows: ["#.#....#.#", "..#......#"] },
    "legs.short": { x: 3, y: 9, rows: ["#.#....#.#"] },
    "legs.none": { rows: [] },
    "eyes.open": { x: 4, y: 2, rows: rows("o......o", 2) },
    "eyes.shut": { x: 3, y: 3, rows: ["oo......oo"] },
    "eyes.happy": { x: 3, y: 2, rows: [".o......o.", "o.o....o.o"] },
    "eyes.sad": { x: 3, y: 2, rows: [".o......o.", "o........o"] },
    "eyes.wide": { x: 3, y: 2, rows: rows("oo......oo", 2) },
    "eyes.shades": { x: 3, y: 2, rows: ["GKKKKKKGKK", "KKK....KKK"] },
    "specs.pair": { x: 3, y: 2, rows: ["GKKKKKKGKK", "KKK....KKK"] },
    "scarf.a": { x: 2, y: 6, rows: ["RRDRRRDRRRDR", "..........RR", "...........R"] },
    "scarf.b": { x: 2, y: 6, rows: ["RRDRRRDRRRDR", "..........RRR", "............RR"] },
    "scarf.half": { x: 2, y: 6, rows: ["......DRRRDR", "..........RR"] },
    "snow.cap1": { x: 5, y: -1, rows: ["EE...E"] },
    "snow.cap2": { x: 3, y: -2, rows: ["..EEE.....", "EEEEEEEEEE"] },
    "snow.cap3": { x: 2, y: -3, rows: ["...EEEE.....", ".EEEEEEEEE..", "EEEEEEEEEEEE"] },
    "snow.fly": { x: -2, y: -4, rows: ["E....E........E...E", "...E......E.........", "E.......E.......E..E"] },
  },
  poses: {
    stand: ["legs.stand", "body.stand", "arms.rest", "eyes.open"],
    squash: ["legs.short", "body.squash", at("arms.rest", 0, 2), at("eyes.open", 0, 2)],
    tall: ["legs.stand", "body.tall", at("arms.rest", 0, -1), at("eyes.open", 0, -1)],
    sit: ["legs.none", "body.sit", at("arms.rest", 0, 3), at("eyes.shut", 0, 4)],
    cheer: ["@stand", "arms.up", "eyes.happy"],
    desk: ["@stand", at("eyes.open", 0, 1), at("laptop.lid", 4, 5)],
  },
  clips: {
    idle: [
      f("@stand", 30), f(["@stand", "eyes.shut"]), f("@stand", 36), f(["@stand", "eyes.shut"]),
      f("@stand", 3), f(["@stand", "eyes.shut"]), f("@stand", 18),
    ],
    look: [
      f("@stand", 4), f(["@stand", at("eyes.open", -1)], 12), f("@stand", 3),
      f(["@stand", at("eyes.open", 1)], 12), f("@stand", 4),
    ],
    clack: [
      ...times(2, [f(["@stand", "arms.up"], 2), f("@stand", 2)]),
      f("@cheer", 6), f("@stand", 4),
    ],
    stretch: [
      f(["@stand", "eyes.shut"], 3),
      f(["@tall", at("arms.up", 0, -2), at("eyes.shut", 0, -1)], 9, { bob: [0, -1] }),
      f(["@squash", at("eyes.shut", 0, 2)], 2, squash), f("@stand", 4),
    ],
    walk: [f(["@stand", "legs.walkA"], 2), f(["@stand", "legs.walkB"], 2)],
    enter: [
      f(["@stand", "arms.reach"], 3, { dy: 9 }),
      f(["@stand", "arms.reach", at("eyes.open", -1)], 4, { dy: 6 }),
      f(["@stand", "arms.reach", at("eyes.open", 1)], 4, { dy: 6 }),
      f(["@stand", "arms.up"], 1, { dy: 3 }), f(["@stand", "arms.up"], 1),
      f("@cheer", 1, { dy: -3 }), f("@cheer", 2, { dy: -4 }), f("@cheer", 1, { dy: -2 }),
      f(["@squash", at("eyes.happy", 0, 2)], 2, squash),
      ...times(2, [f(["@stand", "arms.waveA", "eyes.happy"], 2), f(["@stand", "arms.waveB", "eyes.happy"], 2)]),
      f("@stand", 3),
    ],
    exit: [
      ...times(2, [f(["@stand", "arms.waveA", "eyes.happy"], 2), f(["@stand", "arms.waveB", "eyes.happy"], 2)]),
      f("@squash", 2, squash),
      f(["@stand", "arms.up"], 1, { dy: -3 }), f(["@stand", "arms.up"], 1, { dy: -4 }), f(["@stand", "arms.up"], 1, { dy: -1 }),
      f(["@stand", "arms.up"], 1, { dy: 3 }), f(["@stand", "arms.up"], 1, { dy: 7 }), f(["@stand", "arms.up"], 1, { dy: 12 }),
    ],
    type: times(8, [f(["@desk", "arms.typeA"], 2), f(["@desk", "arms.typeB"], 2)]),
    think: [
      f(["@desk", at("eyes.open", 0, -1), at("dots.one", 14, -3)], 4),
      f(["@desk", at("eyes.open", 0, -1), at("dots.two", 14, -3)], 4),
      f(["@desk", at("eyes.open", 0, -1), at("dots.three", 14, -3)], 8),
    ],
    done: [
      f("@squash", 2, squash),
      f("@cheer", 1, { dy: -3 }), f("@cheer", 2, { dy: -5 }), f("@cheer", 1, { dy: -3 }),
      f(["@squash", at("eyes.happy", 0, 2)], 2, squash),
      f(["@cheer", at("spark.big", -4, -3), at("glint.dot", 18, -1)], 3),
      f(["@stand", "eyes.happy", at("spark.big", 17, -4), at("glint.dot", -3, 0)], 3),
      f("@cheer", 3), f(["@stand", "eyes.happy"], 5),
    ],
    error: [
      ...times(3, [
        f(["@stand", "eyes.sad", at("sweat.drop", 14, -3)], 1, { dx: -1 }),
        f(["@stand", "eyes.sad", at("sweat.drop", 14, -3)], 1, { dx: 1 }),
      ]),
      f(["@stand", "eyes.sad", at("arms.rest", 0, 1), at("sweat.drop", 14, -2)], 14),
      f("@stand", 2),
    ],
    send: [f(["@stand", "arms.waveA", "eyes.happy"], 4), f(["@stand", "arms.waveB", "eyes.happy"], 3), f("@stand", 2)],
    glance: [f(["@stand", at("eyes.open", 0, 1)], 14)],
    pet: [
      f(["@squash", at("eyes.happy", 0, 2)], 3, squash),
      f(["@stand", "eyes.happy", at("heart.full", 5, -6)], 3),
      f(["@squash", at("eyes.happy", 0, 2), at("heart.full", 5, -7)], 3, squash),
      f(["@stand", "eyes.happy", at("heart.full", 5, -8)], 4),
    ],
    dance: [
      ...times(2, [
        f(["@stand", "arms.waveA", "eyes.happy", "legs.walkA", at("note.one", 18, -5)], 2, { dx: 1 }),
        f(["@cheer", at("note.one", 18, -6)], 2, { dx: 2 }),
        f(["@stand", "arms.waveA", "eyes.happy", "legs.walkB", at("note.one", 18, -5)], 2, { dx: 1 }),
        f("@cheer", 2),
        f(["@stand", at("arms.waveA", 0, 0, { flip: true }), "eyes.happy", "legs.walkB", at("note.one", -5, -5)], 2, { dx: -1 }),
        f(["@cheer", at("note.one", -5, -6)], 2, { dx: -2 }),
        f(["@stand", at("arms.waveA", 0, 0, { flip: true }), "eyes.happy", "legs.walkA", at("note.one", -5, -5)], 2, { dx: -1 }),
        f("@cheer", 2),
      ]),
      f(["@squash", at("eyes.happy", 0, 2)], 2, squash),
      f(["@cheer", at("spark.big", -4, -6), at("glint.dot", 18, -4)], 2, { dy: -4 }),
      f(["@cheer", at("spark.big", 17, -5), at("glint.dot", -3, -3)], 2, { dy: -2 }),
      f(["@stand", "eyes.happy"], 4),
    ],
    sleep: [
      f(["@sit"], 6, sit),
      f(["@sit", at("zed.small", 14, 0)], 6, sit),
      f(["@sit", at("zed.small", 16, -3)], 6, sit),
      f(["@sit", at("zed.big", 17, -8)], 8, sit),
    ],
    wake: [
      f(["@sit", at("eyes.open", 0, 4)], 4, sit),
      f(["@tall", at("arms.up", 0, -2), at("eyes.shut", 0, -1)], 6, { bob: [0, -1] }),
      f("@stand", 2),
    ],
    umbrellaUp: [
      f(["@stand", at("eyes.open", 0, -1)], 5),
      f(["@stand", "eyes.shut", ...umbrella("shut")], 2),
      f(["@stand", ...umbrella("half")], 2),
      f(["@stand", "eyes.happy", ...umbrella("open")], 4),
    ],
    umbrellaDown: [
      f(["@stand", ...umbrella("open")], 2), f(["@stand", ...umbrella("half")], 2), f(["@stand", ...umbrella("shut")], 2),
      ...times(2, [f(["@stand", "eyes.shut"], 1, { dx: -1 }), f(["@stand", "eyes.shut"], 1, { dx: 1 })]),
    ],
    umbrellaTwirl: bare([
      ...times(4, [f(["@stand", "eyes.happy", ...umbrella("spin")], 2), f(["@stand", "eyes.happy", ...umbrella("open")], 2)]),
    ]),
    umbrellaPeek: bare([
      f(["@stand", ...umbrella("open")], 2),
      f(["@stand", at("eyes.open", 0, -1), ...umbrella("open", -1)], 10),
      f(["@stand", ...umbrella("open")], 2),
    ]),
    shadesOn,
    shadesOff,
    shadesBreak: bare([
      ...shadesOff, f("@stand", 26), f(["@stand", "eyes.shut"]), f("@stand", 22), ...shadesOn,
    ]),
    scarfOn: [
      ...times(3, [f(["@stand", "eyes.sad"], 1, { dx: -1 }), f(["@stand", "eyes.sad"], 1, { dx: 1 })]),
      f(["@stand", "arms.up", "scarf.half"], 3),
      f(["@stand", "eyes.happy", "scarf.a"], 4),
    ],
    scarfOff: [f(["@stand", "arms.up", "scarf.half"], 3), f("@stand", 2)],
    snowCap: [
      f(["@stand", "snow.cap1"], 14), f(["@stand", "snow.cap2"], 14), f(["@stand", "snow.cap3"], 12),
      f(["@stand", at("eyes.open", 0, -1), "snow.cap3"], 6),
      ...times(3, [f(["@stand", "eyes.shut", "snow.fly"], 1, { dx: -1 }), f(["@stand", "eyes.shut", at("snow.fly", 1, 1)], 1, { dx: 1 })]),
      f(["@stand", "eyes.happy"], 5),
    ],
    shiver: [
      ...times(4, [f(["@stand", "eyes.shut"], 1, { dx: -1 }), f(["@stand", "eyes.shut"], 1, { dx: 1 })]),
      f(["@stand", at("breath.puff", 16, 1)], 3), f(["@stand", at("breath.puff", 18, 0)], 3), f("@stand", 3),
    ],
    mugUp: [
      f(["@stand", at("mug.full", 16, 8)], 2), f(["@stand", at("mug.full", 16, 5)], 2),
      f(["@stand", "eyes.happy", at("mug.full", 16, 3), at("steam.a", 16, 0)], 4),
    ],
    mugDown: [
      f(["@stand", at("mug.full", 16, 3)], 2), f(["@stand", at("mug.full", 16, 6)], 2), f(["@stand", at("mug.full", 16, 9)], 2),
    ],
    sip: bare([
      f(["@stand", at("mug.full", 15, 2), at("steam.a", 15, -1)], 2),
      f(["@tall", at("eyes.shut", 0, -1), at("mug.full", 12, 1)], 8, { bob: [0, -1] }),
      f(["@stand", "eyes.happy", at("mug.full", 16, 3), at("breath.puff", 12, -4)], 3),
      f(["@stand", "eyes.happy", at("mug.full", 16, 3), at("breath.puff", 13, -6)], 3),
    ]),
    cloudGaze: [
      ...Array.from({ length: 12 }, (_, i) =>
        f(["@stand", at("eyes.open", i < 4 ? -1 : i < 8 ? 0 : 1, -1), at("cloud.puff", -10 + i * 3, -8)], 3)),
      f("@stand", 4),
    ],
  },
  on: {
    idle: [{ clip: "idle", weight: 6 }, "look", "clack", "stretch"],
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
    trick: "dance",
  },
  gear: {
    rain: { wear: umbrella("open"), on: "umbrellaUp", off: "umbrellaDown", idle: ["umbrellaTwirl", "umbrellaPeek"], cover: [-1, 17, -7] },
    sunny: { wear: ["eyes.shades"], on: "shadesOn", off: "shadesOff", idle: [{ clip: "shadesBreak", weight: 2 }] },
    snow: {
      wear: [f("scarf.a", 6), f("scarf.b", 6)],
      on: "scarfOn",
      off: "scarfOff",
      idle: ["snowCap", "shiver"],
    },
    cloudy: {
      wear: [f([at("mug.full", 16, 3), at("steam.a", 16, 0)], 5), f([at("mug.full", 16, 3), at("steam.b", 16, 0)], 5)],
      on: "mugUp",
      off: "mugDown",
      idle: ["sip", "cloudGaze"],
    },
  },
};
