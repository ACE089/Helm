import type { MascotFrameSource, MascotLayerSource, MascotPackSource } from "../types";

type Sprites = MascotPackSource["sprites"];

export const f = (draw: MascotLayerSource | MascotLayerSource[], ticks = 1, more: Omit<MascotFrameSource, "draw" | "ticks"> = {}): MascotFrameSource =>
  ({ draw: Array.isArray(draw) ? draw : [draw], ticks, ...more });

export const at = (sprite: string, dx = 0, dy = 0, more: { flip?: boolean; back?: boolean } = {}): MascotLayerSource =>
  ({ sprite, dx, dy, ...more });

export const times = <T>(count: number, items: T[]): T[] => Array.from({ length: count }, () => items).flat();

export const rows = (row: string, count: number): string[] => Array.from({ length: count }, () => row);

export const bare = (frames: MascotFrameSource[]): MascotFrameSource[] => frames.map(frame => ({ ...frame, gear: false }));

export const shake = (draw: MascotLayerSource | MascotLayerSource[], count = 3, more: Omit<MascotFrameSource, "draw" | "ticks" | "dx"> = {}): MascotFrameSource[] =>
  times(count, [f(draw, 1, { ...more, dx: -1 }), f(draw, 1, { ...more, dx: 1 })]);

export const arc = (draw: MascotLayerSource | MascotLayerSource[], path: (number | [number, number])[], more: Omit<MascotFrameSource, "draw" | "ticks" | "dx" | "dy"> = {}): MascotFrameSource[] =>
  path.map(step => f(draw, 1, typeof step === "number" ? { ...more, dy: step } : { ...more, dx: step[0], dy: step[1] }));

export const PROP_COLORS: MascotPackSource["palette"] = {
  K: "#23252b",
  W: "#ffffff",
  G: "#9bd3ff",
  R: "#e5484d",
  D: "#b3353a",
  Y: "#f6c443",
  O: "#f08a24",
  M: "#f3ece0",
  C: "#7a5236",
  S: "#c9ced980",
  Z: "#9aa6c8",
  H: "#f26d85",
  P: "#ffe08a",
  T: "#6fbdf2",
  E: "#e9f3ff",
  A: "#4cc38a",
  1: "#9299aa",
  2: "#cfe6ff",
  3: "#565c6b",
};

export const PROPS: Sprites = {
  "canopy.open": { rows: ["........KK........", "......VUUUUV......", "...UVVVUUUUVVVU...", ".UUUVVVUUUUVVVUUU.", "UUUUVVVUUUUVVVUUUU", "U...V..U..U..V...U"] },
  "canopy.spin": { rows: ["........KK........", "......UVVVVU......", "...VUUUVVVVUUUV...", ".VVVUUUVVVVUUUVVV.", "VVVVUUUVVVVUUUVVVV", "V...U..V..V..U...V"] },
  "canopy.half": { rows: ["........KK........", ".......UUUU.......", "......UVUUVU......", ".....UUVUUVUU.....", ".....UVVUUVVU.....", ".....U..KK..U....."] },
  "canopy.shut": { rows: ["........KK........", "........UU........", ".......UVVU.......", ".......UVVU.......", ".......UVVU.......", "........UU........"] },
  "shaft.long": { x: 8, y: 5, rows: ["KK", "KK", "KK"] },
  "mug.full": { rows: ["MCCM.", "MMMMM", "MMMM."] },
  "steam.a": { rows: [".S..", "..S."] },
  "steam.b": { rows: ["..S.", ".S.."] },
  "laptop.lid": { rows: [".111111.", "11111111", "11121111", "11111111", "33333333"] },
  "heart.full": { rows: [".H.H.", "HHHHH", ".HHH.", "..H.."] },
  "spark.big": { rows: [".P.", "PWP", ".P."] },
  "glint.dot": { rows: ["P"] },
  "note.one": { rows: [".YY", ".Y.", "YY.", "YY."] },
  "zed.small": { rows: ["ZZZ", ".Z.", "ZZZ"] },
  "zed.big": { rows: ["ZZZZ", "..Z.", ".Z..", "ZZZZ"] },
  "sweat.drop": { rows: [".T", "TT", "TT"] },
  "bang.mark": { rows: ["R", "R", "R", ".", "R"] },
  "dots.one": { rows: ["Z"] },
  "dots.two": { rows: ["Z.Z"] },
  "dots.three": { rows: ["Z.Z.Z"] },
  "cloud.puff": { rows: ["..EEE....", ".EEEEEEE.", "EEEEEEEEE", ".ZZZZZZZ."] },
  "breath.puff": { rows: [".E.", "EEE", ".E."] },
  "laser.dot": { rows: ["R"] },
  "check.mark": { rows: ["....A", "...AA", "A.AA.", "AAA..", ".A..."] },
  "cross.mark": { rows: ["R...R", ".R.R.", "..R..", ".R.R.", "R...R"] },
  "ask.mark": { rows: ["ZZZ", "..Z", ".Z.", "...", ".Z."] },
};
