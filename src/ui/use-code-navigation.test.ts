import type { MouseEvent, RefObject } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceFileEntry } from "../bridge/types";

const harness = vi.hoisted(() => ({
  slots: [] as Array<{ value?: unknown; deps?: unknown[]; cleanup?: () => void }>,
  effects: [] as Array<() => void>,
  cursor: 0,
  search: vi.fn(),
  open: vi.fn(),
  clearHover: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("react", () => ({
  useRef: (value: unknown) => {
    const slot = harness.slots[harness.cursor++] ??= { value: { current: value } };
    return slot.value;
  },
  useState: (value: unknown) => {
    const slot = harness.slots[harness.cursor++] ??= { value };
    return [slot.value, (next: unknown) => { slot.value = next; }];
  },
  useCallback: (fn: unknown, deps: unknown[]) => {
    const slot = harness.slots[harness.cursor++] ??= {};
    if (!slot.deps || !deps.every((v, i) => Object.is(v, slot.deps![i]))) {
      slot.value = fn;
      slot.deps = deps;
    }
    return slot.value;
  },
  useEffect: (effect: () => void | (() => void), deps: unknown[]) => {
    const slot = harness.slots[harness.cursor++] ??= {};
    if (slot.deps && deps.every((v, i) => Object.is(v, slot.deps![i]))) return;
    slot.deps = deps;
    harness.effects.push(() => {
      slot.cleanup?.();
      slot.cleanup = effect() || undefined;
    });
  },
}));

vi.mock("../app-store", () => ({ useApp: { getState: () => ({
  activeTabId: "chat", tabs: { chat: { cwd: "/workspace" } },
  openFileInWorkbench: harness.open, showToast: harness.toast,
}) } }));
vi.mock("../bridge", () => ({ bridge: {
  searchWorkspaceFiles: harness.search,
  readWorkspaceFile: vi.fn(),
} }));
vi.mock("../locale", () => ({ msg: (value: string) => value }));
vi.mock("./file-navigation", () => ({
  referenceAt: () => ({ start: 0, end: 4, query: "Type", typeName: "Type" }),
  caretOffsetAt: () => ({ node: {}, offset: 1 }),
  plainOffsetInElement: () => 1,
  textRangeInElement: () => ({ getClientRects: () => [{ left: 0, top: 0, right: 100, bottom: 30 }] }),
  lookupJavaFiles: (_cwd: string, _query: string, load: () => unknown) => load(),
  matchingFiles: (_ref: unknown, entries: unknown) => entries,
}));
vi.mock("./code-hover-highlight", () => ({
  clearStaleCodeRefHovers: vi.fn(),
  applyCodeRefHover: (el: HTMLElement, start: number, end: number) => ({
    el, start, end, rects: [{ left: 0, top: 0, right: 100, bottom: 30 }], clear: harness.clearHover,
  }),
}));

class Surface extends EventTarget {
  style = { cursor: "" };
  isConnected = true;
  contains(target: unknown) { return target === this; }
  closest() { return this; }
}

let container: Surface;
let win: EventTarget;
let frames: Map<number, FrameRequestCallback>;
let nextFrame: number;

beforeEach(() => {
  vi.resetModules();
  harness.slots = [];
  harness.effects = [];
  harness.cursor = 0;
  harness.search.mockReset();
  harness.open.mockReset();
  harness.clearHover.mockReset();
  harness.toast.mockReset();
  container = new Surface();
  win = new EventTarget();
  frames = new Map();
  nextFrame = 0;
  vi.stubGlobal("Element", Surface);
  vi.stubGlobal("navigator", { platform: "MacIntel" });
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", Object.assign(new EventTarget(), {
    hidden: false, elementFromPoint: () => container, querySelector: () => null,
  }));
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frames.set(++nextFrame, cb);
    return nextFrame;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
});

afterEach(() => {
  for (const slot of harness.slots) slot.cleanup?.();
  vi.unstubAllGlobals();
});

async function mount() {
  const { useCodeNavigation } = await import("./use-code-navigation");
  const containerRef = { current: container } as unknown as RefObject<HTMLElement>;
  const resolveLineContext = () => ({ line: "Type value;", lines: ["Type value;"] });
  return (sourcePath = "src/Source.java", active = true, cwd = "/workspace") => {
    harness.cursor = 0;
    const result = useCodeNavigation({
      sourcePath, active, cwd, tabId: "chat", containerRef,
      lineSelector: "[data-code-line]", resolveLineContext,
    });
    for (const effect of harness.effects.splice(0)) effect();
    return result;
  };
}

function pointer(x = 20, metaKey = true): MouseEvent {
  return {
    target: container, button: 0, clientX: x, clientY: 10, metaKey,
    preventDefault: vi.fn(), stopPropagation: vi.fn(),
  } as unknown as MouseEvent;
}

describe("code navigation lifecycle", () => {
  it.each(["file", "workspace", "hidden"])("cancels stale navigation and clears the busy cursor after changing %s", async (change) => {
    let finish!: (value: WorkspaceFileEntry[]) => void;
    harness.search.mockReturnValue(new Promise<WorkspaceFileEntry[]>(resolve => { finish = resolve; }));
    const render = await mount();
    const nav = render();
    nav.handleCodeClick(pointer());
    expect(container.style.cursor).toBe("progress");
    if (change === "file") render("src/Other.java");
    else if (change === "workspace") render("src/Source.java", true, "/other-workspace");
    else render("src/Source.java", false);
    expect(container.style.cursor).toBe("");
    finish([{ path: "Type.java", name: "Type.java", isDir: false, isHidden: false, size: 1 }]);
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(harness.open).not.toHaveBeenCalled();
    expect(harness.toast).not.toHaveBeenCalled();
  });

  it("clears hover on mouse leave and cancels a queued hover repaint", async () => {
    const render = await mount();
    const nav = render();
    nav.handleCodeMouseMove(pointer());
    expect(container.style.cursor).toBe("pointer");
    expect(frames.size).toBe(1);
    nav.handleCodeMouseMove(pointer(150));
    container.dispatchEvent(new Event("mouseleave"));
    expect(harness.clearHover).toHaveBeenCalledOnce();
    expect(container.style.cursor).toBe("");
    expect(frames.size).toBe(0);
  });

  it("clears hover immediately when the modifier is released or the window loses focus", async () => {
    const render = await mount();
    const nav = render();
    nav.handleCodeMouseMove(pointer());
    win.dispatchEvent(Object.assign(new Event("keyup"), { key: "Meta" }));
    expect(container.style.cursor).toBe("");
    expect(frames.size).toBe(0);
    nav.handleCodeMouseMove(pointer());
    win.dispatchEvent(new Event("blur"));
    expect(harness.clearHover).toHaveBeenCalledTimes(2);
    expect(container.style.cursor).toBe("");
    expect(frames.size).toBe(0);
  });
});
