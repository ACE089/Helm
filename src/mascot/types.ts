export const MASCOT_FORMAT = 1;
export const MASCOT_WEATHERS = ["snow", "rain", "sunny", "cloudy"] as const;
export type MascotWeather = (typeof MASCOT_WEATHERS)[number];

export const MASCOT_STATES = ["idle", "work", "sleep", "walk"] as const;
export const MASCOT_MOMENTS = ["enter", "exit", "wake", "send", "type", "done", "error", "pet", "trick"] as const;
export const MASCOT_EVENTS = [...MASCOT_STATES, ...MASCOT_MOMENTS] as const;
export type MascotEvent = (typeof MASCOT_EVENTS)[number];
export type MascotMoment = "send" | "type" | "done" | "error" | "pet" | "trick";
export type MascotActivity = "idle" | "work";

export type MascotLayerSource =
  | string
  | { sprite: string; dx?: number; dy?: number; flip?: boolean; back?: boolean };

export interface MascotFrameSource {
  draw: string | MascotLayerSource[];
  ticks?: number;
  dx?: number;
  dy?: number;
  bob?: [number, number];
  gear?: boolean;
}

export type MascotPoolSource = string | (string | { clip: string; weight?: number })[];

export interface MascotGearSource {
  wear: MascotLayerSource[] | MascotFrameSource[];
  on?: string;
  off?: string;
  idle?: MascotPoolSource;
  cover?: [number, number, number];
}

export interface MascotPackSource {
  format: 1;
  name?: string;
  cell?: number;
  size: [number, number];
  peek?: number;
  palette: Record<string, string>;
  themes?: { light?: Record<string, string>; dark?: Record<string, string> };
  sprites: Record<string, { x?: number; y?: number; rows: string[] }>;
  poses?: Record<string, MascotLayerSource[]>;
  clips: Record<string, MascotFrameSource[]>;
  on: Partial<Record<MascotEvent, MascotPoolSource>>;
  gear?: Partial<Record<MascotWeather, MascotGearSource>>;
}

export interface MascotRun {
  x: number;
  y: number;
  w: number;
  color: number;
}

export interface MascotDraw {
  runs: MascotRun[];
  slot: string;
  dx: number;
  dy: number;
  flip: boolean;
  back: boolean;
}

export interface MascotFrame {
  draw: MascotDraw[];
  ticks: number;
  dx: number;
  dy: number;
  bobX: number;
  bobY: number;
  gear: boolean;
}

export type MascotClip = MascotFrame[];

export interface MascotPool {
  clips: MascotClip[];
  weights: number[];
}

export interface MascotGear {
  wear: MascotClip;
  on?: MascotClip;
  off?: MascotClip;
  idle?: MascotPool;
  cover?: [number, number, number];
}

export interface MascotPack {
  name: string;
  cell: number;
  width: number;
  height: number;
  peek: number;
  colors: { light: string[]; dark: string[] };
  on: Partial<Record<MascotEvent, MascotPool>> & { idle: MascotPool; enter: MascotPool; exit: MascotPool };
  gear: Partial<Record<MascotWeather, MascotGear>>;
}
