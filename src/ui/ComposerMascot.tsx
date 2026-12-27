import { useEffect, useRef, useState, type RefObject } from "react";
import { useApp, type TabState } from "../app-store";
import type { Item } from "../chat/types";
import { mascotFor } from "../mascot/registry";
import { drawMascots } from "../mascot/render";
import { MascotStage, type MascotCover } from "../mascot/stage";
import { fitCanvas } from "./ComposerWeather";

const mainStage = new MascotStage();
const TICK = 100;
const TRICK_CLICKS = 3;
const TRICK_WINDOW = 1400;
const TYPE_PAUSE = 2500;
const MAX_LIFT = 48;
const SIDE_GAP = 8;
const PERCH_INSET = 6;
const DEFAULT_HALF = 24;

export interface MascotRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface MascotObstacle {
  rect: MascotRect;
  perchable: boolean;
}

export interface MascotSurroundings {
  lift: number;
  duck: boolean;
  min: number;
  max: number;
  home: number;
}

export function baseMascotBounds(width: number): { min: number; max: number; home: number } {
  const max = width - 48;
  const min = Math.min(max, Math.max(width * 0.56, 48));
  return { min, max, home: Math.max(min, width - 96) };
}

export function resolveMascotSurroundings({
  width,
  half,
  innerLift,
  outerObstacles,
  popovers = [],
}: {
  width: number;
  half: number;
  innerLift: number;
  outerObstacles: readonly MascotObstacle[];
  popovers?: readonly MascotRect[];
}): MascotSurroundings {
  const base = baseMascotBounds(width);
  if (innerLift > MAX_LIFT) return { lift: 0, duck: true, ...base };

  let lift = Math.max(0, innerLift);
  let min = base.min;
  let max = base.max;
  let groundY = -lift;

  for (const { rect, perchable } of outerObstacles) {
    if (rect.right <= rect.left || rect.bottom <= rect.top) continue;
    if (rect.bottom <= groundY - 28 || rect.top >= groundY) continue;
    if (rect.right <= min - half - SIDE_GAP || rect.left >= max + half + SIDE_GAP) continue;

    // Prefer keeping clear to the right of a left-aligned bar on the current ground.
    const clearMin = Math.max(min, rect.right + half + SIDE_GAP);
    if (clearMin <= max) {
      min = clearMin;
      continue;
    }

    // Otherwise, perch on top of a low perchable bar (e.g. BackgroundTasks) if footing fits.
    const perchLift = -rect.top;
    if (perchable && perchLift >= 0 && perchLift <= MAX_LIFT) {
      const onMin = Math.max(base.min, rect.left + half + PERCH_INSET);
      const onMax = Math.min(base.max, rect.right - half - PERCH_INSET);
      if (onMin <= onMax) {
        lift = perchLift;
        groundY = -lift;
        min = onMin;
        max = onMax;
        continue;
      }
    }

    if (rect.right > min - half - PERCH_INSET && rect.left < max + half + PERCH_INSET) {
      return { lift: 0, duck: true, ...base };
    }
  }

  for (const rect of popovers) {
    if (rect.right <= rect.left || rect.bottom <= rect.top) continue;
    if (rect.bottom <= groundY - 28 || rect.top >= groundY) continue;
    const clearMin = Math.max(min, rect.right + half + SIDE_GAP);
    if (clearMin <= max) min = clearMin;
  }

  const home = Math.min(max, Math.max(min, base.home));
  return { lift, duck: false, min, max, home };
}

function lastTurnEnd(items: readonly Item[]) {
  for (let i = items.length - 1; i >= Math.max(0, items.length - 3); i--) {
    const item = items[i];
    if (item.kind === "turn_end") return item;
  }
}

function surroundings(card: HTMLElement, width: number, half: number): MascotSurroundings {
  const rim = card.getBoundingClientRect();
  const scale = rim.width / width || 1;
  const toLocal = (box: DOMRect): MascotRect => ({
    top: (box.top - rim.top) / scale,
    bottom: (box.bottom - rim.top) / scale,
    left: (box.left - rim.left) / scale,
    right: (box.right - rim.left) / scale,
  });
  const solid = (node: Element) => {
    const box = node.getBoundingClientRect();
    const { position } = getComputedStyle(node);
    return box.width > 0 && box.height > 0 && position !== "absolute" && position !== "fixed";
  };
  const painted = (node: Element) => {
    const style = getComputedStyle(node);
    return style.backgroundColor !== "rgba(0, 0, 0, 0)" || parseFloat(style.borderTopWidth) > 0;
  };

  let ground = rim.top;
  for (let node = card.previousElementSibling; node; node = node.previousElementSibling) {
    if (solid(node)) ground = Math.min(ground, node.getBoundingClientRect().top);
  }
  const innerLift = (rim.top - ground) / scale;

  const outerObstacles: MascotObstacle[] = [];
  const popovers: MascotRect[] = [];
  for (let node = card.parentElement?.previousElementSibling; node; node = node.previousElementSibling) {
    if (!solid(node)) continue;
    for (const popup of node.querySelectorAll('[role="dialog"], .popover-panel')) {
      const { position } = getComputedStyle(popup);
      if (position !== "absolute" && position !== "fixed") continue;
      const box = popup.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) popovers.push(toLocal(box));
    }
    if (painted(node) || node.hasAttribute("data-mascot-perch")) {
      outerObstacles.push({
        rect: toLocal(node.getBoundingClientRect()),
        perchable: node.hasAttribute("data-mascot-perch"),
      });
    } else {
      for (const child of node.children) {
        if (!solid(child)) continue;
        outerObstacles.push({
          rect: toLocal(child.getBoundingClientRect()),
          perchable: child.hasAttribute("data-mascot-perch"),
        });
      }
    }
  }

  return resolveMascotSurroundings({ width, half, innerLift, outerObstacles, popovers });
}

export function ComposerMascot({ tab, running = false, cover, preview = false }: {
  tab?: TabState;
  running?: boolean;
  cover?: RefObject<MascotCover | null>;
  preview?: boolean;
}) {
  const enabled = useApp(s => s.settings.composerMascot);
  const weather = useApp(s => s.settings.composerWeather);
  const plugins = useApp(s => s.plugins);
  const current = useApp(s => (s.activeTabId ? s.tabs[s.activeTabId]?.harness : undefined) ?? s.welcomeTab.harness);
  const paused = useApp(s => !preview && (s.tasksOpen || s.settingsOpen));
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [stage] = useState(() => (preview ? new MascotStage() : mainStage));
  const turns = useRef<{ tab?: string; end?: string; running: boolean }>({ running: false });

  const harness = tab?.harness ?? current;
  const pack = enabled ? mascotFor(harness, plugins) : null;
  const end = tab && lastTurnEnd(tab.chat.items);
  const halfRef = useRef(DEFAULT_HALF);
  halfRef.current = pack ? (pack.width * pack.cell) / 2 : DEFAULT_HALF;

  useEffect(() => {
    if (enabled) stage.setPack(pack ? harness : null, pack);
    else stage.clear();
  }, [stage, enabled, harness, pack]);
  useEffect(() => stage.setWeather(weather === "off" ? null : weather), [stage, weather]);

  useEffect(() => {
    const seen = turns.current;
    const same = seen.tab === tab?.id;
    stage.setActivity(running ? "work" : "idle");
    if (same && running && !seen.running) stage.notify("send");
    if (same && seen.running && !running && end && end.id !== seen.end && !end.interrupted) stage.notify(end.isError ? "error" : "done");
    turns.current = { tab: tab?.id, end: end?.id, running };
  }, [stage, tab?.id, running, end?.id, end?.isError, end?.interrupted]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const card = canvas.closest<HTMLElement>(".composer-card");
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    let dark = false;
    let width = 0;
    let height = 0;
    let timer = 0;
    let beat = 0;
    let typed = 0;
    let clicks: number[] = [];

    const paint = () => {
      drawMascots(ctx, stage.views(), width, height, dark, stage.lift);
      if (cover) cover.current = stage.cover();
    };
    const syncSurroundings = () => {
      if (!width) return;
      if (!card || preview) {
        const base = baseMascotBounds(width);
        stage.setBounds(base.min, base.max, base.home);
        stage.setLift(0);
        stage.setDucking(false);
        return;
      }
      const body = stage.body();
      const half = body ? (body.right - body.left) / 2 : halfRef.current;
      const layout = surroundings(card, width, half);
      stage.setBounds(layout.min, layout.max, layout.home);
      stage.setLift(layout.lift);
      stage.setDucking(layout.duck);
    };
    const tick = () => {
      if (beat++ % 2 === 0) syncSurroundings();
      if (reduced.matches) stage.settle();
      if (stage.tick() || reduced.matches) paint();
    };
    const refresh = () => {
      window.clearInterval(timer);
      if (document.hidden) return;
      dark = document.documentElement.dataset.theme === "dark";
      ({ width, height } = fitCanvas(canvas, ctx));
      if (!width || !height) return;
      syncSurroundings();
      if (reduced.matches) stage.settle();
      paint();
      if (!paused) timer = window.setInterval(tick, reduced.matches ? TICK * 10 : TICK);
    };
    const press = (event: PointerEvent) => {
      const body = stage.body();
      const target = event.target instanceof Element ? event.target : null;
      if (!body || paused || target?.closest('[role="dialog"], [role="menu"], [role="listbox"], .popover-panel')) return;
      const box = canvas.getBoundingClientRect();
      const scale = box.width / canvas.clientWidth || 1;
      const x = (event.clientX - box.left) / scale;
      const up = (box.bottom - event.clientY) / scale - stage.lift;
      if (x < body.left || x > body.right || up < 0 || up > body.top) return;
      clicks = [...clicks.filter(at => event.timeStamp - at < TRICK_WINDOW), event.timeStamp];
      if (clicks.length < TRICK_CLICKS) return stage.notify("pet");
      clicks = [];
      stage.notify("trick");
    };
    const type = (event: Event) => {
      if (event.timeStamp - typed < TYPE_PAUSE) return;
      typed = event.timeStamp;
      stage.notify("type");
    };

    const syncOnLayout = () => {
      syncSurroundings();
      if (reduced.matches && width && height) {
        stage.settle();
        paint();
      }
    };
    const resize = new ResizeObserver(refresh);
    resize.observe(canvas);
    const layoutResize = new ResizeObserver(syncOnLayout);
    if (card?.parentElement) layoutResize.observe(card.parentElement);
    if (card?.parentElement?.parentElement) layoutResize.observe(card.parentElement.parentElement);
    const footerChildren = new MutationObserver(syncOnLayout);
    if (card?.parentElement?.parentElement) footerChildren.observe(card.parentElement.parentElement, { childList: true });
    const theme = new MutationObserver(refresh);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    reduced.addEventListener("change", refresh);
    document.addEventListener("visibilitychange", refresh);
    document.addEventListener("pointerdown", press, true);
    card?.addEventListener("input", type);
    return () => {
      window.clearInterval(timer);
      resize.disconnect();
      layoutResize.disconnect();
      footerChildren.disconnect();
      theme.disconnect();
      reduced.removeEventListener("change", refresh);
      document.removeEventListener("visibilitychange", refresh);
      document.removeEventListener("pointerdown", press, true);
      card?.removeEventListener("input", type);
      if (cover) cover.current = null;
    };
  }, [stage, enabled, paused, cover, preview]);

  if (!enabled) return null;
  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={`pointer-events-none absolute bottom-full left-0 -z-10 w-full select-none ${preview ? "h-24" : "h-[120px]"}`}
    />
  );
}
