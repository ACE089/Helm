import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge, SessionSummary } from "./bridge/types";
import { createMockBridge } from "./bridge/mock";
import { DEFAULT_WORKSPACE_META } from "./settings";
import {
  applyPreviewOrder,
  buildEntries,
  groupEntriesByProject,
  mergeMissingOrder,
  reorderManualList,
  sortEntries,
  sortProjectGroups,
  sortProjectsTabList,
  type Entry,
} from "./sidebar-order";
import { startListReorderDrag } from "./ui/list-drag";

const mockBridge = createMockBridge("guard-down");

vi.mock("./bridge", () => ({
  bridge: new Proxy({} as Bridge, {
    get(_target, property) {
      return mockBridge[property as keyof Bridge];
    },
  }),
}));

import { useApp } from "./app-store";
import { ProjectGroupHeader } from "./ui/Sidebar";

const makeSummary = (
  id: string,
  cwd: string,
  modifiedAtMs: number,
  harness: SessionSummary["harness"] = "claude",
): SessionSummary => ({
  id,
  harness,
  path: `/tmp/${id}.jsonl`,
  cwd,
  projectName: cwd.split("/").filter(Boolean).pop() ?? cwd,
  title: `Session ${id}`,
  modifiedAtMs,
});

const makeEntry = (key: string, cwd: string, time: number): Entry => ({
  harness: "claude",
  key,
  sessionId: key,
  title: key,
  cwd,
  projectName: cwd.split("/").filter(Boolean).pop() ?? cwd,
  time,
  tabId: null,
  summary: null,
  status: "idle",
  live: false,
  pinned: false,
  archived: false,
});

function stubBrowserGlobals() {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("window", {
    location: { search: "" },
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({ matches: false }),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  vi.stubGlobal("document", {
    visibilityState: "hidden",
    documentElement: { dataset: {} },
    body: { style: { cursor: "", userSelect: "" } },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
}

describe("sidebar-order pure helpers", () => {
  it("sorts project groups by manualProjectOrder in manual mode and by time in recent mode", () => {
    const groups = [
      { cwd: "/p/atlas", time: 500 },
      { cwd: "/p/2demo", time: 300 },
      { cwd: "/p/workspace", time: 100 },
      { cwd: "/p/new-unseen", time: 900 },
    ];

    expect(sortProjectGroups(groups, "recent", ["/p/workspace", "/p/atlas"]).map((g) => g.cwd)).toEqual([
      "/p/new-unseen",
      "/p/atlas",
      "/p/2demo",
      "/p/workspace",
    ]);

    expect(
      sortProjectGroups(groups, "manual", ["/p/workspace", "/p/2demo", "/p/atlas"]).map((g) => g.cwd),
    ).toEqual(["/p/workspace", "/p/2demo", "/p/atlas", "/p/new-unseen"]);
  });

  it("lets manualOrder take precedence even over undated (time === 0) entries", () => {
    const entries = [
      makeEntry("dated-1", "/p/a", 200),
      makeEntry("dated-2", "/p/a", 100),
      makeEntry("undated", "/p/a", 0),
    ];
    expect(sortEntries(entries, "manual", []).map((e) => e.key)).toEqual(["dated-1", "dated-2", "undated"]);
    expect(sortEntries(entries, "manual", ["undated", "dated-2", "dated-1"]).map((e) => e.key)).toEqual([
      "undated",
      "dated-2",
      "dated-1",
    ]);
  });

  it("seeds missing siblings in visual order and moves items adjacently in a single reorder", () => {
    const seeded = reorderManualList(["/p/other"], "/p/workspace", "/p/2demo", [
      "/p/atlas",
      "/p/2demo",
      "/p/workspace",
    ]);
    expect(seeded).toEqual(["/p/other", "/p/atlas", "/p/workspace", "/p/2demo"]);

    const movedDown = reorderManualList(seeded, "/p/atlas", "/p/workspace");
    expect(movedDown).toEqual(["/p/other", "/p/workspace", "/p/atlas", "/p/2demo"]);

    expect(reorderManualList(movedDown, "/p/atlas", "/p/atlas")).toBe(movedDown);
  });

  it("sorts projects tab top-level projects by manualProjectOrder while keeping worktree spaces nested", () => {
    const spaces = [{ path: "/p/atlas/.worktree/feat", parentCwd: "/p/atlas" }];
    const spacePaths = new Set(["/p/atlas/.worktree/feat"]);
    const allProjects = [
      "/p/2demo",
      "/p/atlas",
      "/p/atlas/.worktree/feat",
      "/p/workspace",
    ];
    const entries = [
      makeEntry("s1", "/p/2demo", 100),
      makeEntry("s2", "/p/atlas/.worktree/feat", 500),
      makeEntry("s3", "/p/workspace", 50),
    ];

    expect(
      sortProjectsTabList(allProjects, entries, "manual", ["/p/workspace", "/p/atlas", "/p/2demo"], spacePaths, spaces),
    ).toEqual([
      "/p/workspace",
      "/p/atlas",
      "/p/atlas/.worktree/feat",
      "/p/2demo",
    ]);

    expect(
      sortProjectsTabList(allProjects, entries, "recent", ["/p/workspace", "/p/atlas"], spacePaths, spaces),
    ).toEqual(allProjects);
  });

  it("avoids unnecessary array allocation in mergeMissingOrder when all items exist", () => {
    const order = ["/p/a", "/p/b"];
    expect(mergeMissingOrder(order, ["/p/a", "/p/b"])).toBe(order);
    expect(mergeMissingOrder(order, ["/p/b", "/p/c"])).toEqual(["/p/a", "/p/b", "/p/c"]);
  });

  it("computes live drag preview order without mutating source array", () => {
    const list = ["a", "b", "c", "d"];
    expect(applyPreviewOrder(list, 3, 1)).toEqual(["a", "d", "b", "c"]);
    expect(applyPreviewOrder(list, 0, 2)).toEqual(["b", "c", "a", "d"]);
    expect(applyPreviewOrder(list, 1, 1)).toBe(list);
    expect(list).toEqual(["a", "b", "c", "d"]);
  });
});

describe("app-store manual project ordering", () => {
  beforeEach(() => {
    stubBrowserGlobals();
    useApp.setState((state) => ({
      sessions: [],
      tabs: {},
      activeTabId: null,
      recentProjects: [],
      booted: false,
      workspace: { ...DEFAULT_WORKSPACE_META, sidebarSort: "manual", manualOrder: [], manualProjectOrder: [] },
      settings: state.settings,
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps an existing project in place instead of moving it to top when creating a new chat in manual mode", () => {
    const now = Date.now();
    useApp.setState({
      sessions: [
        makeSummary("s-secondary", "/p/2demo", now - 32 * 60_000),
        makeSummary("s-atlas", "/p/ATLAS", now - 86_400_000),
        makeSummary("s-ws", "/p/workspace", now - 3 * 86_400_000),
      ],
    });

    // Even before any manual drag, creating a new chat in ATLAS must freeze pre-existing order first.
    useApp.getState().newChat("/p/ATLAS");

    const state = useApp.getState();
    expect(state.workspace.sidebarSort).toBe("manual");
    expect(state.workspace.manualProjectOrder).toEqual(["/p/2demo", "/p/ATLAS", "/p/workspace"]);

    const entries = buildEntries(state.sessions, Object.values(state.tabs), state.workspace);
    const groups = sortProjectGroups(
      groupEntriesByProject(entries, {
        managedProjects: state.workspace.managedProjects,
        sidebarSort: state.workspace.sidebarSort,
        manualOrder: state.workspace.manualOrder,
      }),
      state.workspace.sidebarSort,
      state.workspace.manualProjectOrder,
    );
    expect(groups.map((g) => g.cwd)).toEqual(["/p/2demo", "/p/ATLAS", "/p/workspace"]);

    // Switching to recent sort moves ATLAS to the front due to its brand-new session; switching back restores manual order.
    state.setSidebarSort("recent");
    const recentGroups = sortProjectGroups(
      groups,
      useApp.getState().workspace.sidebarSort,
      useApp.getState().workspace.manualProjectOrder,
    );
    expect(recentGroups.map((g) => g.cwd)).toEqual(["/p/ATLAS", "/p/2demo", "/p/workspace"]);

    useApp.getState().setSidebarSort("manual");
    const restoredGroups = sortProjectGroups(
      groups,
      useApp.getState().workspace.sidebarSort,
      useApp.getState().workspace.manualProjectOrder,
    );
    expect(restoredGroups.map((g) => g.cwd)).toEqual(["/p/2demo", "/p/ATLAS", "/p/workspace"]);
  });

  it("moves projects up and down via moveProjectOrder and keeps worktree space chats mapped to parentCwd", () => {
    const now = Date.now();
    useApp.setState((state) => ({
      sessions: [
        makeSummary("s-secondary", "/p/2demo", now - 10_000),
        makeSummary("s-atlas", "/p/ATLAS", now - 20_000),
        makeSummary("s-ws", "/p/workspace", now - 30_000),
      ],
      workspace: {
        ...state.workspace,
        worktreeSpaces: [
          {
            path: "/p/ATLAS/.worktree/task-1",
            parentCwd: "/p/ATLAS",
            name: "task-1",
            branch: "feat/task-1",
            repos: [],
            createdAtMs: now - 5000,
          },
        ],
      },
    }));

    useApp.getState().moveProjectOrder("/p/workspace", "/p/2demo");
    expect(useApp.getState().workspace.manualProjectOrder).toEqual([
      "/p/workspace",
      "/p/2demo",
      "/p/ATLAS",
    ]);

    // Creating a new chat inside a worktree space must neither move ATLAS nor pollute manualProjectOrder with the space path.
    useApp.getState().newChat("/p/ATLAS/.worktree/task-1");
    expect(useApp.getState().workspace.manualProjectOrder).toEqual([
      "/p/workspace",
      "/p/2demo",
      "/p/ATLAS",
    ]);

    // Appending a brand-new project preserves all prior ordered projects at the top.
    useApp.getState().addProject("/p/brand-new");
    expect(useApp.getState().workspace.manualProjectOrder).toEqual([
      "/p/workspace",
      "/p/2demo",
      "/p/ATLAS",
      "/p/brand-new",
    ]);
  });

  it("snapshots initial project order on setSidebarSort('manual') and boot()", async () => {
    const now = Date.now();
    useApp.setState((state) => ({
      sessions: [
        makeSummary("s-1", "/p/alpha", now - 1000),
        makeSummary("s-2", "/p/beta", now - 5000),
      ],
      workspace: { ...state.workspace, sidebarSort: "recent", manualProjectOrder: [] },
    }));

    useApp.getState().setSidebarSort("manual");
    expect(useApp.getState().workspace.sidebarSort).toBe("manual");
    expect(useApp.getState().workspace.manualProjectOrder).toEqual(["/p/alpha", "/p/beta"]);

    // Now test computeCurrentProjectOrder directly with boot()
    useApp.setState((state) => ({
      workspace: { ...state.workspace, sidebarSort: "manual", manualProjectOrder: [] },
    }));
    await useApp.getState().boot();
    await vi.waitFor(() => {
      expect(useApp.getState().workspace.manualProjectOrder.length).toBeGreaterThan(0);
    });
    const frozenOrder = [...useApp.getState().workspace.manualProjectOrder];
    const lastProject = frozenOrder[frozenOrder.length - 1];
    useApp.getState().newChat(lastProject);
    expect(useApp.getState().workspace.manualProjectOrder).toEqual(frozenOrder);
  });

  it("renders ProjectGroupHeader without extra move up/down buttons", () => {
    const html = renderToStaticMarkup(
      createElement(ProjectGroupHeader, {
        cwd: "/p/ATLAS",
        projectName: "ATLAS",
        collapsed: false,
        canReorder: true,
        onToggleCollapse: () => undefined,
        onPointerDragStart: () => undefined,
      }),
    );
    expect(html).toContain("ATLAS");
    expect(html).not.toContain("上移项目");
    expect(html).not.toContain("下移项目");
  });
});

describe("startListReorderDrag slider drag helper", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("tracks pointer movement, updates live preview index across midpoints, commits on drop, and suppresses trailing click", () => {
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const add = (type: string, fn: (event: unknown) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    };
    const remove = (type: string, fn: (event: unknown) => void) => {
      listeners.get(type)?.delete(fn);
    };
    const emit = (type: string, event: unknown) => {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
    };

    vi.stubGlobal("window", {
      addEventListener: add,
      removeEventListener: remove,
      getSelection: () => ({ removeAllRanges: () => undefined }),
    });
    vi.stubGlobal("document", {
      body: { style: { cursor: "", userSelect: "" } },
    });

    const makeEl = (top: number, bottom: number, left = 8, width = 240) =>
      ({
        getBoundingClientRect: () => ({ top, bottom, left, width, height: bottom - top }),
      }) as unknown as HTMLElement;

    const elements = new Map<string, HTMLElement>([
      ["a", makeEl(0, 30)],
      ["b", makeEl(34, 64)],
      ["c", makeEl(68, 98)],
    ]);
    let previewOrder = ["a", "b", "c"];

    const events: string[] = [];
    startListReorderDrag(
      { clientX: 20, clientY: 80, button: 0 },
      {
        sourceId: "c",
        sourceIndex: 2,
        sourceElement: elements.get("c")!,
        getItems: () => previewOrder.map((id) => ({ id, element: elements.get(id)! })),
        onDragStart: (info) => events.push(`start:${info.grabOffsetY}`),
        onPointerMove: (y) => events.push(`move:${y}`),
        onTargetIndexChange: (idx) => {
          events.push(`target:${idx}`);
          previewOrder = applyPreviewOrder(["a", "b", "c"], 2, idx);
          // Simulate shifted layout positions after live preview update
          elements.set(previewOrder[0], makeEl(0, 30));
          elements.set(previewOrder[1], makeEl(34, 64));
          elements.set(previewOrder[2], makeEl(68, 98));
        },
        onCommit: (idx) => events.push(`commit:${idx}`),
        onEnd: () => events.push("end"),
      },
    );

    // Small jitter below threshold does not start dragging
    emit("mousemove", { clientX: 21, clientY: 81 });
    expect(events).toEqual([]);

    // Cross threshold starts slider drag
    emit("mousemove", { clientX: 20, clientY: 72 });
    expect(events).toEqual(["start:12"]);

    // Drag up above "a"'s midpoint (15) -> target index becomes 0
    emit("mousemove", { clientX: 20, clientY: 10 });
    expect(events).toEqual(["start:12", "move:10", "target:0"]);
    expect(previewOrder).toEqual(["c", "a", "b"]);

    // Staying at y = 10 does not oscillate back ("a" shifted to 34..64, midpoint 49)
    emit("mousemove", { clientX: 20, clientY: 10 });
    expect(events).toEqual(["start:12", "move:10", "target:0", "move:10"]);

    emit("mouseup", {});
    expect(events).toEqual(["start:12", "move:10", "target:0", "move:10", "commit:0", "end"]);

    let prevented = false;
    let stopped = false;
    emit("click", {
      preventDefault: () => { prevented = true; },
      stopPropagation: () => { stopped = true; },
    });
    expect(prevented).toBe(true);
    expect(stopped).toBe(true);
  });

  it("cancels drag cleanly on Escape without committing", () => {
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    vi.stubGlobal("window", {
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (event: unknown) => void) => {
        listeners.get(type)?.delete(fn);
      },
      getSelection: () => ({ removeAllRanges: () => undefined }),
    });
    vi.stubGlobal("document", {
      body: { style: { cursor: "", userSelect: "" } },
    });

    const el = (top: number, bottom: number) =>
      ({
        getBoundingClientRect: () => ({ top, bottom, left: 0, width: 200, height: bottom - top }),
      }) as unknown as HTMLElement;

    const events: string[] = [];
    const elA = el(0, 30);
    const elB = el(34, 64);
    startListReorderDrag(
      { clientX: 10, clientY: 50, button: 0 },
      {
        sourceId: "b",
        sourceIndex: 1,
        sourceElement: elB,
        getItems: () => [
          { id: "a", element: elA },
          { id: "b", element: elB },
        ],
        onDragStart: () => events.push("start"),
        onPointerMove: () => undefined,
        onTargetIndexChange: (idx) => events.push(`target:${idx}`),
        onCommit: (idx) => events.push(`commit:${idx}`),
        onEnd: () => events.push("end"),
      },
    );

    for (const fn of [...(listeners.get("mousemove") ?? [])]) fn({ clientX: 10, clientY: 42 });
    for (const fn of [...(listeners.get("mousemove") ?? [])]) fn({ clientX: 10, clientY: 10 });
    for (const fn of [...(listeners.get("keydown") ?? [])]) fn({ key: "Escape" });

    expect(events).toEqual(["start", "target:0", "end"]);
  });
});
