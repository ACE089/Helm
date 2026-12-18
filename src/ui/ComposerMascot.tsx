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

function lastTurnEnd(items: readonly Item[]) {
  for (let i = items.length - 1; i >= Math.max(0, items.length - 3); i--) {
    const item = items[i];
    if (item.kind === "turn_end") return item;
  }
}

function surroundings(card: HTMLElement, body: MascotCover | null) {
  if (!body) return { lift: 0, duck: false };
  const rim = card.getBoundingClientRect();
  const scale = rim.width / card.offsetWidth || 1;
  const solid = (node: Element) => {
    const box = node.getBoundingClientRect();
    const { position } = getComputedStyle(node);
    return box.width > 0 && box.height > 0 && position !== "absolute" && position !== "fixed";
  };
  let ground = rim.top;
  for (let node = card.previousElementSibling; node; node = node.previousElementSibling) {
    if (solid(node)) ground = Math.min(ground, node.getBoundingClientRect().top);
  }
  const hits = (node: Element) => {
    const box = node.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.bottom > ground - 28 * scale && box.top < ground
      && box.right > rim.left + (body.left - 6) * scale && box.left < rim.left + (body.right + 6) * scale;
  };
  const lift = (rim.top - ground) / scale;
  let duck = lift > MAX_LIFT;
  for (let node = card.parentElement?.previousElementSibling; node && !duck; node = node.previousElementSibling) {
    if (!solid(node) || !hits(node)) continue;
    const style = getComputedStyle(node);
    duck = style.backgroundColor !== "rgba(0, 0, 0, 0)" || parseFloat(style.borderTopWidth) > 0 || [...node.children].some(hits);
  }
  return { lift: duck ? 0 : lift, duck };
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
    const tick = () => {
      if (card && beat++ % 5 === 0) {
        const { lift, duck } = surroundings(card, stage.body());
        stage.setLift(lift);
        stage.setDucking(duck);
      }
      if (reduced.matches) stage.settle();
      if (stage.tick() || reduced.matches) paint();
    };
    const refresh = () => {
      window.clearInterval(timer);
      if (document.hidden) return;
      dark = document.documentElement.dataset.theme === "dark";
      ({ width, height } = fitCanvas(canvas, ctx));
      if (!width || !height) return;
      const max = width - 48;
      const min = Math.min(max, Math.max(width * 0.56, 48));
      stage.setBounds(min, max, Math.max(min, width - 96));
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

    const resize = new ResizeObserver(refresh);
    resize.observe(canvas);
    const theme = new MutationObserver(refresh);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    reduced.addEventListener("change", refresh);
    document.addEventListener("visibilitychange", refresh);
    document.addEventListener("pointerdown", press, true);
    card?.addEventListener("input", type);
    return () => {
      window.clearInterval(timer);
      resize.disconnect();
      theme.disconnect();
      reduced.removeEventListener("change", refresh);
      document.removeEventListener("visibilitychange", refresh);
      document.removeEventListener("pointerdown", press, true);
      card?.removeEventListener("input", type);
      if (cover) cover.current = null;
    };
  }, [stage, enabled, paused, cover]);

  if (!enabled) return null;
  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={`pointer-events-none absolute bottom-full left-0 -z-10 w-full select-none ${preview ? "h-24" : "h-[120px]"}`}
    />
  );
}
