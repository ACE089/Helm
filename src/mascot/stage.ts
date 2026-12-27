import type { MascotActivity, MascotClip, MascotDraw, MascotFrame, MascotMoment, MascotPack, MascotPool, MascotWeather } from "./types";

export interface MascotView {
  pack: MascotPack;
  x: number;
  dy: number;
  flip: boolean;
  draw: MascotDraw[];
}

export interface MascotCover {
  left: number;
  right: number;
  top: number;
}

type Playing = "enter" | "exit" | "gear" | "once" | "idle" | "work" | "walk" | "sleep";

interface Actor {
  key: string;
  pack: MascotPack;
  x: number;
  flip: boolean;
  wait: number;
  playing: Playing;
  clip: MascotClip;
  index: number;
  left: number;
  cut: boolean;
  worn: MascotWeather | null;
  donning: MascotWeather | null;
  wearIndex: number;
  wearLeft: number;
  moment: MascotMoment | null;
  waking: boolean;
  target: number | null;
  duck: number;
  quiet: number;
  previous: MascotClip | null;
}

const SLEEP_AFTER = 1500;
const LIFT_STEP = 6;
const ROAM_CHANCE = 0.14;
const INTERRUPTIBLE: readonly Playing[] = ["idle", "work", "walk", "sleep"];

export class MascotStage {
  private actors: Actor[] = [];
  private weather: MascotWeather | null = null;
  private activity: MascotActivity = "idle";
  private ducking = false;
  private perch = 0;
  private raised = 0;
  private min = 0;
  private max = 0;
  private home = 0;

  constructor(private readonly random: () => number = Math.random) {}

  setBounds(min: number, max: number, home: number) {
    const unplaced = this.max === 0;
    this.min = min;
    this.max = Math.max(min, max);
    this.home = this.clamp(home);
    for (const actor of this.actors) {
      actor.x = unplaced ? this.home : this.clamp(actor.x);
      if (actor.target !== null) actor.target = this.clamp(actor.target);
    }
  }

  setPack(key: string | null, pack: MascotPack | null) {
    const current = this.current();
    if (current && pack && current.key === key) {
      if (current.pack === pack) return;
      current.pack = pack;
      current.worn = current.donning = current.moment = current.target = null;
      this.next(current);
      return;
    }
    if (current) this.leave(current);
    if (!pack || key === null) return;
    const leaving = this.actors.filter(actor => actor.playing === "exit");
    const reach = pack.width * pack.cell + 12;
    let x = this.home;
    if (leaving.some(actor => Math.abs(actor.x - x) < reach)) {
      const left = this.clamp(x - reach);
      const right = this.clamp(x + reach);
      const room = (spot: number) => Math.min(...leaving.map(actor => Math.abs(actor.x - spot)));
      x = room(left) >= room(right) ? left : right;
    }
    const actor: Actor = {
      key, pack, x, flip: false, wait: leaving.length ? 3 : 1, playing: "enter", clip: this.pick(pack.on.enter, null), index: 0, left: 0,
      cut: false, worn: null, donning: null, wearIndex: 0, wearLeft: 0, moment: null, waking: false, target: null, duck: 0, quiet: 0, previous: null,
    };
    actor.left = actor.clip[0].ticks;
    this.actors.push(actor);
  }

  setWeather(weather: MascotWeather | null) {
    if (weather === this.weather) return;
    this.weather = weather;
    this.stir();
  }

  setActivity(activity: MascotActivity) {
    if (activity === this.activity) return;
    this.activity = activity;
    this.stir();
  }

  setDucking(ducking: boolean) {
    this.ducking = ducking;
    const actor = this.current();
    if (ducking && actor?.playing === "walk") actor.cut = true;
  }

  setLift(lift: number) {
    this.perch = Math.max(0, Math.round(lift));
    if (this.actors.every(actor => actor.wait > 0)) this.raised = this.perch;
  }

  get lift() {
    return this.raised;
  }

  notify(moment: MascotMoment) {
    const actor = this.current();
    if (!actor || actor.wait > 0) return;
    if (moment === "type" && (actor.playing !== "idle" || actor.moment)) return;
    if (actor.pack.on[moment]) actor.moment = moment;
    this.stir();
  }

  clear() {
    this.actors = [];
  }

  settle() {
    const current = this.current();
    this.actors = current ? [current] : [];
    this.raised = this.perch;
    if (!current) return;
    Object.assign(current, { wait: 0, moment: null, waking: false, target: null, donning: null, cut: false, wearIndex: 0, duck: this.duckTarget(current) });
    current.worn = this.wanted(current);
    current.wearLeft = current.worn ? current.pack.gear[current.worn]!.wear[0].ticks : 0;
    this.play(current, current.pack.on.idle.clips[0], "idle");
  }

  tick(): boolean {
    let changed = this.raised !== this.perch;
    this.raised += Math.sign(this.perch - this.raised) * Math.min(LIFT_STEP, Math.abs(this.perch - this.raised));
    for (const actor of [...this.actors]) changed = this.step(actor) || changed;
    return changed;
  }

  views(): MascotView[] {
    return this.actors.filter(actor => actor.wait === 0).map(actor => {
      const frame = actor.clip[actor.index];
      return {
        pack: actor.pack,
        x: actor.x + (actor.flip ? -frame.dx : frame.dx) * actor.pack.cell,
        dy: frame.dy + actor.duck,
        flip: actor.flip,
        draw: this.dressed(actor, frame),
      };
    });
  }

  cover(): MascotCover | null {
    const actor = this.current();
    const gear = actor?.worn ? actor.pack.gear[actor.worn] : undefined;
    if (!actor || !gear?.cover || actor.wait > 0 || actor.duck > 0) return null;
    const frame = actor.clip[actor.index];
    if (!frame.gear) return null;
    const { cell, width, height } = actor.pack;
    const [from, to, top] = gear.cover;
    const [left, right] = actor.flip ? [width - to, width - from] : [from, to];
    const origin = actor.x + (actor.flip ? -frame.dx : frame.dx) * cell - (width * cell) / 2;
    const shift = actor.flip ? -frame.bobX : frame.bobX;
    return {
      left: origin + (left + shift) * cell,
      right: origin + (right + shift) * cell,
      top: (height - top - frame.bobY - frame.dy) * cell + this.raised,
    };
  }

  body(): MascotCover | null {
    const actor = this.current();
    if (!actor || actor.wait > 0 || actor.playing === "enter") return null;
    const { cell, width, height } = actor.pack;
    const half = (width * cell) / 2;
    return { left: actor.x - half, right: actor.x + half, top: Math.max(0, height - actor.duck) * cell };
  }

  private current(): Actor | undefined {
    return this.actors.find(actor => actor.playing !== "exit");
  }

  private clamp(x: number) {
    return Math.min(this.max, Math.max(this.min, x));
  }

  private wanted(actor: Actor): MascotWeather | null {
    return this.weather && actor.pack.gear[this.weather] ? this.weather : null;
  }

  private duckTarget(actor: Actor) {
    return this.ducking && actor.playing !== "exit" ? actor.pack.height - actor.pack.peek : 0;
  }

  private stir() {
    const actor = this.current();
    if (!actor) return;
    actor.quiet = 0;
    if (actor.playing === "sleep") actor.waking = true;
    if (INTERRUPTIBLE.includes(actor.playing)) actor.cut = true;
  }

  private leave(actor: Actor) {
    if (actor.wait > 0) {
      this.actors = this.actors.filter(item => item !== actor);
      return;
    }
    actor.moment = actor.target = actor.donning = null;
    this.play(actor, this.pick(actor.pack.on.exit, null), "exit");
  }

  private pick(pool: MascotPool, avoid: MascotClip | null, extra?: MascotPool): MascotClip {
    const clips = extra ? [...pool.clips, ...extra.clips] : pool.clips;
    const weights = extra ? [...pool.weights, ...extra.weights] : pool.weights;
    const draw = () => {
      let roll = this.random() * weights.reduce((sum, weight) => sum + weight, 0);
      return clips.find((_, i) => (roll -= weights[i]) < 0) ?? clips[clips.length - 1];
    };
    const clip = draw();
    return clip === avoid && clips.length > 1 ? clips[0] : clip;
  }

  private play(actor: Actor, clip: MascotClip, playing: Playing) {
    actor.clip = clip;
    actor.playing = playing;
    actor.index = 0;
    actor.left = clip[0].ticks;
    actor.cut = false;
  }

  private step(actor: Actor): boolean {
    if (actor.wait > 0) return --actor.wait === 0;
    let changed = false;

    const duck = this.duckTarget(actor);
    if (actor.duck !== duck) {
      actor.duck += Math.sign(duck - actor.duck) * Math.min(2, Math.abs(duck - actor.duck));
      changed = true;
    }

    const wear = actor.worn ? actor.pack.gear[actor.worn]!.wear : null;
    if (wear && wear.length > 1 && --actor.wearLeft <= 0) {
      actor.wearIndex = (actor.wearIndex + 1) % wear.length;
      actor.wearLeft = wear[actor.wearIndex].ticks;
      changed = true;
    }

    if (actor.playing === "idle") actor.quiet++;
    if (actor.playing === "walk" && actor.target !== null) {
      const distance = actor.target - actor.x;
      actor.x += Math.sign(distance) * Math.min(actor.pack.cell, Math.abs(distance));
      changed = true;
      if (actor.x === actor.target) actor.cut = true;
    }

    if (actor.cut) {
      this.next(actor);
      return true;
    }
    if (--actor.left > 0) return changed;
    if (++actor.index < actor.clip.length) {
      actor.left = actor.clip[actor.index].ticks;
      return true;
    }
    if (actor.playing === "exit") {
      this.actors = this.actors.filter(item => item !== actor);
      return true;
    }
    if (actor.playing === "walk" && actor.target !== null) {
      this.play(actor, actor.clip, "walk");
      return true;
    }
    if (actor.donning) {
      actor.worn = actor.donning;
      actor.donning = null;
      actor.wearIndex = 0;
      actor.wearLeft = actor.pack.gear[actor.worn]!.wear[0].ticks;
    }
    this.next(actor);
    return true;
  }

  private next(actor: Actor) {
    const { pack } = actor;
    actor.target = null;

    const wanted = this.wanted(actor);
    if (actor.worn !== wanted) {
      const old = actor.worn ? pack.gear[actor.worn] : undefined;
      actor.worn = null;
      if (old?.off) return this.play(actor, old.off, "gear");
      if (wanted) {
        const gear = pack.gear[wanted]!;
        if (gear.on) {
          actor.donning = wanted;
          return this.play(actor, gear.on, "gear");
        }
        actor.worn = wanted;
        actor.wearIndex = 0;
        actor.wearLeft = gear.wear[0].ticks;
      }
    }

    if (actor.waking) {
      actor.waking = false;
      if (pack.on.wake) return this.play(actor, this.pick(pack.on.wake, null), "once");
    }
    if (actor.moment) {
      const pool = pack.on[actor.moment];
      actor.moment = null;
      if (pool) return this.play(actor, this.pick(pool, null), "once");
    }
    if (this.activity === "work" && pack.on.work) return this.play(actor, this.pick(pack.on.work, null), "work");
    if (this.activity === "idle" && actor.quiet >= SLEEP_AFTER && pack.on.sleep) return this.play(actor, this.pick(pack.on.sleep, null), "sleep");

    const reach = pack.width * pack.cell;
    if (pack.on.walk && !this.ducking && this.activity === "idle" && this.max - this.min > reach && this.random() < ROAM_CHANCE) {
      const target = Math.round((this.min + this.random() * (this.max - this.min)) / pack.cell) * pack.cell;
      if (Math.abs(target - actor.x) >= reach / 2) {
        actor.target = this.clamp(target);
        actor.flip = actor.target < actor.x;
        return this.play(actor, this.pick(pack.on.walk, null), "walk");
      }
    }
    const clip = this.pick(pack.on.idle, actor.previous, actor.worn ? pack.gear[actor.worn]!.idle : undefined);
    actor.previous = clip;
    this.play(actor, clip, "idle");
  }

  private dressed(actor: Actor, frame: MascotFrame): MascotDraw[] {
    const wear = actor.worn && frame.gear && actor.duck === 0 ? actor.pack.gear[actor.worn]!.wear[actor.wearIndex] : null;
    return wear ? wearGear(frame, wear) : frame.draw;
  }
}

export function wearGear(frame: MascotFrame, wear: MascotFrame): MascotDraw[] {
  const out = [...frame.draw];
  for (const layer of wear.draw) {
    const draw = { ...layer, dx: layer.dx + frame.bobX, dy: layer.dy + frame.bobY };
    const at = out.findIndex(item => item.slot === draw.slot);
    if (at >= 0) out[at] = draw;
    else if (draw.back) out.unshift(draw);
    else out.push(draw);
  }
  return out;
}
