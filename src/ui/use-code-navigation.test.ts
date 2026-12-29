import type { MouseEvent, RefObject } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceFileContent, WorkspaceFileEntry, WorkspaceSymbolMatch } from "../bridge/types";
import type { FileReference } from "./file-navigation";

const harness = vi.hoisted(() => ({
  slots: [] as Array<{ value?: unknown; deps?: unknown[]; cleanup?: () => void }>,
  effects: [] as Array<() => void>,
  cursor: 0,
  search: vi.fn(),
  searchSymbol: vi.fn(),
  readFile: vi.fn(),
  open: vi.fn(),
  clearHover: vi.fn(),
  applyHover: vi.fn(),
  toast: vi.fn(),
  referenceAt: vi.fn<(...args: unknown[]) => FileReference | null>(),
  plainOffset: vi.fn<(...args: unknown[]) => number | null>(),
  textRange: vi.fn(),
  javaMethodLineInType: vi.fn<(...args: unknown[]) => number | undefined>(),
  javaDeclarationLine: vi.fn<(...args: unknown[]) => number | undefined>(),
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
  searchWorkspaceSymbol: harness.searchSymbol,
  readWorkspaceFile: harness.readFile,
} }));
vi.mock("../locale", () => ({ msg: (value: string) => value }));
vi.mock("./file-navigation", () => ({
  referenceAt: (...args: unknown[]) => harness.referenceAt(...args),
  caretOffsetAt: () => ({ node: {}, offset: 1 }),
  plainOffsetInElement: (...args: unknown[]) => harness.plainOffset(...args),
  textRangeInElement: (...args: unknown[]) => harness.textRange(...args),
  lookupJavaFiles: (_cwd: string, _query: string, load: () => unknown) => load(),
  matchingFiles: (_ref: unknown, entries: unknown) => entries,
  javaMethodLineInType: (...args: unknown[]) => harness.javaMethodLineInType(...args),
  javaDeclarationLine: (...args: unknown[]) => harness.javaDeclarationLine(...args),
  declarationLineForLanguage: () => undefined,
  lookupExternalDependency: () => Promise.resolve(null),
  readRelativeFileReference: () => Promise.resolve(null),
}));
vi.mock("./code-hover-highlight", () => ({
  clearStaleCodeRefHovers: vi.fn(),
  applyCodeRefHover: (el: HTMLElement, start: number, end: number, precomputedRects?: DOMRect[]) => {
    harness.applyHover(el, start, end, precomputedRects);
    return {
      el,
      start,
      end,
      rects: precomputedRects ?? [{ left: 0, top: 0, right: 100, bottom: 30 }],
      clear: harness.clearHover,
    };
  },
}));

class Surface extends EventTarget {
  cursorWrites = 0;
  private _cursor = "";
  style = {
    get cursor() {
      return this._owner._cursor;
    },
    set cursor(val: string) {
      this._owner.cursorWrites += 1;
      this._owner._cursor = val;
    },
    _owner: null as unknown as Surface,
  };
  dataset: Record<string, string | undefined> = {};
  isConnected = true;
  constructor() {
    super();
    this.style._owner = this;
  }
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
  harness.searchSymbol.mockReset();
  harness.readFile.mockReset();
  harness.open.mockReset();
  harness.clearHover.mockReset();
  harness.applyHover.mockReset();
  harness.toast.mockReset();
  harness.referenceAt.mockReset();
  harness.referenceAt.mockReturnValue({ start: 0, end: 4, query: "Type", typeName: "Type" });
  harness.plainOffset.mockReset();
  harness.plainOffset.mockReturnValue(1);
  harness.textRange.mockReset();
  harness.textRange.mockReturnValue({ getClientRects: () => [{ left: 0, top: 0, right: 100, bottom: 30 }] });
  harness.javaMethodLineInType.mockReset();
  harness.javaDeclarationLine.mockReset();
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

  it("syncs data-nav-mod attribute on container without React re-renders and clears on release/blur/visibility/inactive", async () => {
    const render = await mount();
    const nav = render();
    expect(container.dataset.navMod).toBeUndefined();

    win.dispatchEvent(Object.assign(new Event("keydown"), { key: "Meta", repeat: false }));
    expect(container.dataset.navMod).toBe("true");

    win.dispatchEvent(Object.assign(new Event("keyup"), { key: "Meta" }));
    expect(container.dataset.navMod).toBeUndefined();

    nav.handleCodeMouseMove(pointer(20, true));
    expect(container.dataset.navMod).toBe("true");
    // Precomputed rects passed straight to applyCodeRefHover to avoid post-write reflow
    expect(harness.applyHover).toHaveBeenCalledWith(
      container,
      0,
      4,
      [{ left: 0, top: 0, right: 100, bottom: 30 }],
    );

    win.dispatchEvent(new Event("blur"));
    expect(container.dataset.navMod).toBeUndefined();

    nav.handleCodeMouseMove(pointer(20, true));
    expect(container.dataset.navMod).toBe("true");
    (document as unknown as { hidden: boolean }).hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    expect(container.dataset.navMod).toBeUndefined();
    (document as unknown as { hidden: boolean }).hidden = false;

    nav.handleCodeMouseMove(pointer(20, true));
    expect(container.dataset.navMod).toBe("true");
    render("src/Source.java", false);
    expect(container.dataset.navMod).toBeUndefined();
  });

  it("caches hover misses by (lineEl, offset) and <2px jitter, invalidating on scroll", async () => {
    harness.referenceAt.mockReturnValue(null);
    const render = await mount();
    const nav = render();

    nav.handleCodeMouseMove(pointer(20, true));
    expect(harness.referenceAt).toHaveBeenCalledTimes(1);
    expect(container.cursorWrites).toBe(0);

    // Flush rAF so next move evaluates immediately
    for (const cb of Array.from(frames.values())) cb(0);
    frames.clear();

    // Same offset & <2px jitter -> skipped before referenceAt
    nav.handleCodeMouseMove(pointer(21, true));
    expect(harness.referenceAt).toHaveBeenCalledTimes(1);
    for (const cb of Array.from(frames.values())) cb(0);
    frames.clear();

    // Larger move at same (lineEl, offset) -> still hits miss-cache and skips referenceAt
    nav.handleCodeMouseMove(pointer(40, true));
    expect(harness.referenceAt).toHaveBeenCalledTimes(1);
    for (const cb of Array.from(frames.values())) cb(0);
    frames.clear();

    // Scroll clears miss-cache -> next move re-evaluates referenceAt
    container.dispatchEvent(new Event("scroll"));
    nav.handleCodeMouseMove(pointer(40, true));
    expect(harness.referenceAt).toHaveBeenCalledTimes(2);
  });

  it("routes Cmd-click on a constant to usages and opens a unique match directly", async () => {
    harness.referenceAt.mockReturnValue({
      start: 0, end: 4, query: "LIMIT", member: "LIMIT", constantKind: "declaration",
      callKind: "constant", ownerType: "Limits", ownerPackage: "example",
    });
    const match = {
      path: "Use.java", name: "Use.java", line: 5, lineText: "return Limits.LIMIT;",
      matchStart: 14, matchEnd: 19, isDeclaration: false,
    };
    harness.searchSymbol.mockResolvedValueOnce([match]).mockResolvedValueOnce([match, { ...match, line: 8 }]);
    harness.readFile.mockResolvedValue({ path: match.path });
    const render = await mount();
    const nav = render();
    nav.handleCodeClick(pointer());
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(harness.searchSymbol).toHaveBeenCalledWith("/workspace", "LIMIT", "usages",
      expect.objectContaining({ callKind: "constant", ownerType: "Limits", ownerPackage: "example" }));
    expect(harness.open).toHaveBeenCalledWith("Use.java", expect.objectContaining({ line: 5 }));
    nav.handleCodeClick(pointer());
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(render().symbolPicker).toMatchObject({ symbol: "LIMIT", constant: true, mode: "usages" });
    expect(harness.open).toHaveBeenCalledTimes(1);
  });

  it("forwards rich symbol options (ownerPackage, arity, receiverExpr, callKind) to searchWorkspaceSymbol", async () => {
    harness.referenceAt.mockReturnValue({
      start: 0,
      end: 8,
      query: "preCheck",
      member: "preCheck",
      methodKind: "call",
      ownerPackage: "com/example/flow",
      arity: 1,
      receiverExpr: "selector.select(ds)",
      callKind: "chained",
      exts: ["java", "kt"],
    });
    harness.searchSymbol.mockResolvedValue([
      {
        path: "app/src/main/java/com/example/flow/BaseChecker.java",
        name: "BaseChecker.java",
        line: 25,
        lineText: "public void preCheck(Object x) {}",
        matchStart: 12,
        matchEnd: 20,
        isDeclaration: true,
      },
    ] satisfies WorkspaceSymbolMatch[]);
    harness.readFile.mockResolvedValue({
      path: "app/src/main/java/com/example/flow/BaseChecker.java",
      name: "BaseChecker.java",
      size: 40,
      isBinary: false,
      isImage: false,
      truncated: false,
      content: "public class BaseChecker {}",
      mediaType: null,
      imageData: null,
      language: "java",
    } satisfies WorkspaceFileContent);

    const render = await mount();
    const nav = render();
    nav.handleCodeClick(pointer(20, true));
    for (let i = 0; i < 8; i += 1) await Promise.resolve();

    expect(harness.searchSymbol).toHaveBeenCalledWith(
      "/workspace",
      "preCheck",
      "declarations",
      expect.objectContaining({
        exts: ["java", "kt"],
        sourcePath: "src/Source.java",
        ownerPackage: "com/example/flow",
        arity: 1,
        receiverExpr: "selector.select(ds)",
        callKind: "chained",
      }),
    );
    expect(harness.open).toHaveBeenCalledWith(
      "app/src/main/java/com/example/flow/BaseChecker.java",
      expect.objectContaining({ line: 25 }),
    );
  });

  it("resolves inherited methods via searchWorkspaceSymbol when javaMethodLineInType returns undefined", async () => {
    harness.referenceAt.mockReturnValue({
      start: 0,
      end: 5,
      query: "com/example/ChildService",
      targetPath: "com/example/ChildService",
      typeName: "ChildService",
      member: "reset",
      methodKind: "call",
      ownerType: "ChildService",
      ownerPackage: "com/example",
      arity: 1,
      callKind: "instance",
      exts: ["java", "kt"],
    });
    harness.search.mockResolvedValue([
      { path: "app/src/main/java/com/example/ChildService.java", name: "ChildService.java", isDir: false, isHidden: false, size: 10 },
    ]);
    harness.readFile.mockImplementation(async (_cwd: string, path: string) => ({
      path,
      name: path.split("/").pop()!,
      size: 50,
      isBinary: false,
      isImage: false,
      truncated: false,
      content: "public class ChildService extends BaseService {}",
      mediaType: null,
      imageData: null,
      language: "java",
    }));
    harness.javaMethodLineInType.mockReturnValue(undefined);
    harness.javaDeclarationLine.mockReturnValue(1);

    // Case 1: single inherited match -> jump straight to BaseService.java
    harness.searchSymbol.mockResolvedValueOnce([
      {
        path: "app/src/main/java/com/example/BaseService.java",
        name: "BaseService.java",
        line: 42,
        lineText: "protected void reset(int id) {}",
        matchStart: 15,
        matchEnd: 20,
        isDeclaration: true,
        ownerType: "BaseService",
        confidence: "exact",
      },
    ]);

    const render = await mount();
    const nav = render();
    nav.handleCodeClick(pointer(20, true));
    for (let i = 0; i < 10; i += 1) await Promise.resolve();

    expect(harness.searchSymbol).toHaveBeenCalledWith(
      "/workspace",
      "reset",
      "declarations",
      expect.objectContaining({
        ownerType: "ChildService",
        ownerPackage: "com/example",
        arity: 1,
        callKind: "inherited",
      }),
    );
    expect(harness.open).toHaveBeenCalledWith(
      "app/src/main/java/com/example/BaseService.java",
      expect.objectContaining({ line: 42 }),
    );

    // Case 2: multiple matches -> opens symbolPicker with matches
    harness.open.mockReset();
    harness.searchSymbol.mockResolvedValueOnce([
      {
        path: "app/src/main/java/com/example/BaseService.java",
        name: "BaseService.java",
        line: 42,
        lineText: "protected void reset(int id) {}",
        matchStart: 15,
        matchEnd: 20,
        isDeclaration: true,
        ownerType: "BaseService",
        confidence: "exact",
      },
      {
        path: "app/src/main/java/com/example/Resettable.java",
        name: "Resettable.java",
        line: 8,
        lineText: "void reset(int id);",
        matchStart: 5,
        matchEnd: 10,
        isDeclaration: true,
        ownerType: "Resettable",
        confidence: "exact",
      },
    ]);
    nav.handleCodeClick(pointer(20, true));
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    const afterMulti = render();
    expect(afterMulti.symbolPicker).toMatchObject({
      symbol: "reset",
      ownerType: "ChildService",
      mode: "declarations",
    });
    expect(afterMulti.symbolPicker?.matches).toHaveLength(2);
    expect(harness.open).not.toHaveBeenCalled();

    // Case 3: 0 matches -> fall back to ChildService class line
    harness.open.mockReset();
    harness.searchSymbol.mockResolvedValueOnce([]);
    afterMulti.handleCodeClick(pointer(20, true));
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(harness.open).toHaveBeenCalledWith(
      "app/src/main/java/com/example/ChildService.java",
      expect.objectContaining({ line: 1 }),
    );
  });

  it("reuses fileViewerCache on Cmd+Click without redundant readWorkspaceFile IPC", async () => {
    const { fileViewerCache } = await import("./file-viewer-cache");
    fileViewerCache.clear();
    const cachedDoc: WorkspaceFileContent = {
      path: "src/TargetService.java",
      name: "TargetService.java",
      size: 64,
      isBinary: false,
      isImage: false,
      truncated: false,
      content: "public class TargetService {\n    public void run() {}\n}\n",
      mediaType: null,
      imageData: null,
      language: "java",
      stamp: "stamp-hot-1",
    };
    fileViewerCache.set("/workspace", cachedDoc.path, {
      stamp: "stamp-hot-1",
      content: cachedDoc,
      lines: cachedDoc.content!.split("\n"),
      maxLineChars: 30,
      highlightedLines: null,
      highlightedComplete: false,
    });

    harness.referenceAt.mockReturnValue({
      start: 0,
      end: 13,
      query: "TargetService",
      typeName: "TargetService",
    });
    harness.search.mockResolvedValue([
      { path: "src/TargetService.java", name: "TargetService.java", isDir: false, isHidden: false, size: 64 },
    ]);
    harness.javaDeclarationLine.mockReturnValue(1);

    const render = await mount();
    const nav = render();
    nav.handleCodeClick(pointer(20, true));
    for (let i = 0; i < 8; i += 1) await Promise.resolve();

    expect(harness.readFile).not.toHaveBeenCalled();
    expect(harness.open).toHaveBeenCalledWith(
      "src/TargetService.java",
      expect.objectContaining({ preloaded: cachedDoc, line: 1 }),
    );
    fileViewerCache.clear();
  });

  it("suppresses Cmd+hover DOM lookups during rapid scroll bursts and resumes cleanly once scroll settles", async () => {
    vi.useFakeTimers();
    try {
      const render = await mount();
      const nav = render();

      // Establish pointer inside with Cmd held
      nav.handleCodeMouseMove(pointer(20, true));
      expect(harness.referenceAt).toHaveBeenCalledTimes(1);
      for (const cb of Array.from(frames.values())) cb(0);
      frames.clear();

      // Rapid scroll burst (2 events within 80ms) activates scroll-burst hover suppression
      container.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(16);
      container.dispatchEvent(new Event("scroll"));

      // Mousemove during active burst does NOT invoke expensive referenceAt lookups
      nav.handleCodeMouseMove(pointer(40, true));
      nav.handleCodeMouseMove(pointer(60, true));
      expect(harness.referenceAt).toHaveBeenCalledTimes(1);

      // Once scroll settles (>90ms), hover re-evaluates cleanly once
      vi.advanceTimersByTime(100);
      expect(harness.referenceAt).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
