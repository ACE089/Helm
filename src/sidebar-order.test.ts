import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bridge, SessionSummary } from "./bridge/types";
import { createMockBridge } from "./bridge/mock";
import { DEFAULT_SETTINGS, DEFAULT_WORKSPACE_META, loadRecentProjects, loadSettings, loadWorkspaceMeta, saveSettings } from "./settings";
import { ARCHIVED_CARD_ID, buildProjectCards, cardSections, visibleProjectCards } from "./ui/sidebar-cards";
import { ProjectCards } from "./ui/ProjectCards";
import { resolvePrimaryNewChatCwd, startPrimaryNewChat, startSidebarChat } from "./ui/sidebar-new-chat";
import { collectVisibleSidebar } from "./ui/sidebar-entries";
import {
  applyPreviewOrder,
  buildEntries,
  collectSidebarProjects,
  groupEntriesByProject,
  mergeMissingOrder,
  olderProjectSessions,
  reorderManualList,
  sliceVisibleSessions,
  sortEntries,
  sortProjectGroups,
  sortProjectsTabList,
  type Entry,
} from "./sidebar-order";
import { startListReorderDrag } from "./ui/list-drag";
import { computeGridTargetIndex, startGridReorderDrag } from "./ui/grid-drag";

const mockBridge = createMockBridge("guard-down");

vi.mock("./bridge", () => ({
  bridge: new Proxy({} as Bridge, {
    get(_target, property) {
      return mockBridge[property as keyof Bridge];
    },
  }),
}));

import { isBlankNewChatTab, useApp, type TabState } from "./app-store";
import { Header } from "./ui/Header";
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

describe("project card layout", () => {
  it("exposes project actions and a direct new chat without attaching them to All or Archived", () => {
    const path = "/path/to/studio";
    const cards = buildProjectCards(
      [path],
      [{ ...makeEntry("old", path, 1), archived: true }],
      { ...DEFAULT_WORKSPACE_META, archivedIds: ["old"] },
    );
    const html = renderToStaticMarkup(createElement(ProjectCards, {
      cards, selected: null,
      projectLabel: () => "Studio", removable: new Set([path]),
      onSelect: vi.fn(), onNewChat: vi.fn(), onCreateWorktree: vi.fn(), onRemove: vi.fn(),
    }));
    expect(html).toContain("project-card-actions");
    expect(html).toContain('aria-label="在 Studio 新建会话"');
    expect(html).toContain('aria-label="Studio 的项目操作"');
    expect(html).toContain("已归档");
    expect(html).not.toContain("在 全部 新建会话");
    expect(html).not.toContain("在 已归档 新建会话");
  });

  it("does not rediscover archived projects or allow a filtered zero to hide live work", () => {
    const root = "/path/to/atlas";
    const space = "/path/to/feature";
    const other = "/path/to/other";
    const workspace = {
      ...DEFAULT_WORKSPACE_META, sidebarHarnessFilter: "claude" as const,
      worktreeSpaces: [{ parentCwd: root, path: space, name: "feature", branch: "feature", repos: [], createdAtMs: 1 }],
    };
    const entries: Entry[] = [
      { ...makeEntry("old", "/path/to/past", 1), archived: true },
      { ...makeEntry("current", other, 2), pinned: true, harness: "codex" },
    ];
    const { projects, removable } = collectSidebarProjects(entries, workspace, ["/path/to/empty"], "/path/to/past");
    expect(projects).toEqual(["/path/to/empty", other, root, space]);
    expect(removable).toEqual(new Set(["/path/to/empty"]));
    expect(buildProjectCards(projects, entries, workspace).find(card => card.cwd === other)?.count).toBe(0);
  });

  it("combines worktree sessions with their owner, places Archived beside All by default, and respects archivedCardIndex and runtime filter", () => {
    const root = "/path/to/atlas";
    const space = "/path/to/feature";
    const other = "/path/to/other/atlas";
    const workspace = {
      ...DEFAULT_WORKSPACE_META, sidebarHarnessFilter: "claude" as const, manualProjectOrder: [other, root], archivedIds: ["c", "e"],
      worktreeSpaces: [{ parentCwd: root, path: space, name: "feature", branch: "feature", repos: [], createdAtMs: 1 }],
    };
    const entries: Entry[] = [
      { ...makeEntry("a", root, 3), pinned: true },
      { ...makeEntry("b", space + "/client", 5), status: "running" },
      { ...makeEntry("c", other, 6), archived: true },
      { ...makeEntry("d", root, 7), harness: "codex" },
      { ...makeEntry("e", root, 8), archived: true, harness: "codex" },
    ];
    const cards = buildProjectCards([root, space, other], entries, workspace);
    expect(cards.map(card => [card.kind, card.cwd, card.count])).toEqual([
      ["all", null, 2],
      ["archived", null, 1],
      ["project", other, 0],
      ["project", root, 2],
    ]);
    expect(cards[1].id).toBe(ARCHIVED_CARD_ID);
    expect(cards[3].summary).toEqual({ status: "running", count: 1, harness: "claude" });

    // Custom archivedCardIndex repositions Archived in manual mode and clamps out-of-range values.
    const moved = buildProjectCards([root, space, other], entries, { ...workspace, archivedCardIndex: 1 });
    expect(moved.map(card => card.id)).toEqual(["", other, ARCHIVED_CARD_ID, root]);
    const clamped = buildProjectCards([root, space, other], entries, { ...workspace, archivedCardIndex: 99 });
    expect(clamped.map(card => card.id)).toEqual(["", other, root, ARCHIVED_CARD_ID]);

    // Recent sort keeps Archived beside All regardless of manual archivedCardIndex.
    const recent = buildProjectCards([root, space, other], entries, {
      ...workspace, sidebarSort: "recent", archivedCardIndex: 2,
    });
    expect(recent.map(card => card.id)).toEqual(["", ARCHIVED_CARD_ID, root, other]);
  });

  it("keeps All, Archived beside All, and any selected project or moved archived card visible after collapsing the grid", () => {
    const paths = Array.from({ length: 9 }, (_, i) => "/path/to/project-" + i);
    const archivedEntry = [{ ...makeEntry("arch", paths[0], 1), archived: true }];
    const cards = buildProjectCards(paths, archivedEntry, {
      ...DEFAULT_WORKSPACE_META, archivedIds: ["arch"],
    });
    expect(visibleProjectCards(cards, null, false)).toHaveLength(6);
    expect(visibleProjectCards(cards, null, false).map(card => card.id)).toEqual(["", ARCHIVED_CARD_ID, ...paths.slice(0, 4)]);
    const visible = visibleProjectCards(cards, paths[8], false);
    expect(visible.map(card => card.id)).toEqual(["", ARCHIVED_CARD_ID, ...paths.slice(0, 3), paths[8]]);
    expect(visibleProjectCards(cards, paths[8], true)).toHaveLength(11);

    // If Archived was moved past the 6-card fold, selecting it still brings it into view.
    const movedCards = buildProjectCards(paths, archivedEntry, {
      ...DEFAULT_WORKSPACE_META, archivedIds: ["arch"], archivedCardIndex: 9,
    });
    expect(visibleProjectCards(movedCards, null, false).some(card => card.kind === "archived")).toBe(false);
    expect(visibleProjectCards(movedCards, ARCHIVED_CARD_ID, false).map(card => card.id)).toEqual([
      "", ...paths.slice(0, 4), ARCHIVED_CARD_ID,
    ]);
  });

  it("keeps the archive card available before history loads and under a filter with no matches", () => {
    const workspace = { ...DEFAULT_WORKSPACE_META, archivedIds: ["arch"], sidebarHarnessFilter: "codex" as const };
    const archived = { ...makeEntry("arch", "/project/studio", 1), archived: true };
    for (const entries of [[], [archived]]) {
      expect(buildProjectCards([], entries, workspace).find(card => card.id === ARCHIVED_CARD_ID)?.count).toBe(0);
    }
    expect(buildProjectCards([], [archived], { ...workspace, sidebarHarnessFilter: "all" }).at(-1)?.count).toBe(1);
    expect(buildProjectCards([], [], DEFAULT_WORKSPACE_META).some(card => card.id === ARCHIVED_CARD_ID)).toBe(false);
  });

  it("excludes Router projects and their loaded sessions from the sidebar cards", () => {
    const root = "/project/router";
    const sibling = "/project/router-tools";
    const space = "/project/space";
    const workspace = { ...DEFAULT_WORKSPACE_META, managedProjects: [root], worktreeSpaces: [
      { parentCwd: root, path: space, name: "space", branch: "feature", repos: [], createdAtMs: 1 },
    ] };
    const visible = makeEntry("visible", sibling, 3);
    const { entries, projects } = collectVisibleSidebar({
      entries: [makeEntry("reserved", `${root}/child`, 1), makeEntry("reserved-worktree", space, 2), visible],
      workspace, recentProjects: [root, sibling], activeCwd: space, routerRoots: [root],
    });
    expect(entries).toEqual([visible]);
    expect(buildProjectCards(projects, entries, workspace).map(card => card.cwd)).toEqual([null, sibling]);
  });

  it("shows each session once, preserving ordering inside each local calendar section", () => {
    const midnight = (date: number) => new Date(2026, 2, date).getTime();
    const entries: Entry[] = [
      { ...makeEntry("p", "/p", 0), status: "running", pinned: true },
      { ...makeEntry("q", "/p", 0), status: "pending" },
      { ...makeEntry("r", "/p", 0), status: "running" },
      makeEntry("y", "/p", midnight(10) - 1),
      makeEntry("a", "/p", midnight(10)),
      makeEntry("b", "/p", midnight(10) + 1),
      makeEntry("w", "/p", midnight(3)),
      makeEntry("o", "/p", midnight(3) - 1),
      makeEntry("undated", "/p", 0),
    ];
    expect(cardSections(entries, midnight(10) + 2).map(([key, group]) =>
      [key, group.entries.map(entry => entry.key)])).toEqual([
        ["pinned", ["p"]], ["working", ["q", "r"]], ["today", ["a", "b"]],
        ["yesterday", ["y"]], ["week", ["w"]], ["older", ["o", "undated"]],
      ]);
  });
});

describe("automatic session folding", () => {
  const day = 86_400_000;
  const now = 100 * day;
  const rule = { mode: "days" as const, days: 7, count: 2 };

  it("uses a rolling window without a count limit and keeps the cutoff inclusive", () => {
    const rows = Array.from({ length: 16 }, (_, i) => makeEntry(String(i), "/project", now - i * day));
    const visible = (days: number) => {
      const older = olderProjectSessions(rows, [], null, { ...rule, days }, now);
      return rows.filter(row => !older.has(row));
    };
    expect(visible(7)).toEqual(rows.slice(0, 8));
    expect(visible(14)).toEqual(rows.slice(0, 15));
    expect(olderProjectSessions(rows, [], null, { ...rule, mode: "off" }, now).size).toBe(0);
    expect(olderProjectSessions(rows, [], null, rule, now + 1).has(rows[7])).toBe(true);
  });

  it("keeps the most recent sessions per project across spaces and respects manual display order", () => {
    const rows = [
      makeEntry("old", "/project", 1), makeEntry("other", "/other", 1),
      makeEntry("space", "/feature/sub", 2), makeEntry("latest", "/project", 3),
    ];
    const older = olderProjectSessions(rows, [{ path: "/feature", parentCwd: "/project" }], null, { ...rule, mode: "count" }, now);
    expect([...older].map(row => row.key)).toEqual(["old"]);
    expect(rows.map(row => row.key)).toEqual(["old", "other", "space", "latest"]);
  });

  it("preserves active, pinned, unread and actionable sessions in both modes", () => {
    const rows: Entry[] = [
      { ...makeEntry("active", "/project", 0), tabId: "selected" },
      { ...makeEntry("pinned", "/project", 1), pinned: true },
      { ...makeEntry("archive", "/project", 1), archived: true },
      ...(["pending", "running", "error", "unread"] as const).map(status => ({ ...makeEntry(status, "/project", now - 10 * day), status })),
      makeEntry("old", "/project", 5), makeEntry("recent", "/project", now), makeEntry("second", "/project", now - day),
    ];
    for (const mode of ["days", "count"] as const) {
      const older = olderProjectSessions(rows, [], "selected", { ...rule, mode }, now);
      expect([...older].map(row => row.key)).toEqual(["old"]);
    }
  });
});

describe("sidebar session activity", () => {
  const tab = (id: string, patch: Partial<TabState> = {}, chat: Partial<TabState["chat"]> = {}) => ({
    id, harness: "kimi", cwd: "/path/to/project", projectName: "project", title: null,
    live: true, unread: false, lastError: false, startingPrompt: null,
    injectedPrompts: [], queuedPrompts: [], lastActiveAt: 20, updatedAt: 20,
    ...patch,
    chat: { sessionId: "kimi-session", status: "idle", pending: [], items: [], ...chat },
  }) as TabState;

  it("shows running throughout send preparation and injected follow-ups, with confirmation taking priority", () => {
    for (const patch of [{ startingPrompt: "Send message" }, { injectedPrompts: ["Follow up"] }]) {
      const active = tab("active", patch);
      expect(buildEntries([], [active], DEFAULT_WORKSPACE_META)[0].status).toBe("running");
      active.chat = { ...active.chat, pending: [{ requestId: "permission" } as TabState["chat"]["pending"][number]] };
      expect(buildEntries([], [active], DEFAULT_WORKSPACE_META)[0].status).toBe("pending");
    }
    expect(buildEntries([], [tab("idle")], DEFAULT_WORKSPACE_META)[0].status).toBe("live");
    expect(buildEntries([], [tab("stopped", { live: false })], DEFAULT_WORKSPACE_META)[0].status).toBe("idle");
  });

  it("keeps the busy tab associated with a session regardless of duplicate-tab order or history availability", () => {
    const idle = tab("idle", { live: false, updatedAt: 100 });
    const busyTabs = [
      tab("running", {}, { status: "running" }),
      tab("starting", {}, { status: "starting" }),
      tab("preparing", { startingPrompt: "Send message" }),
      tab("injected", { injectedPrompts: ["Follow up"] }),
      tab("pending", {}, { pending: [{ requestId: "permission" } as TabState["chat"]["pending"][number]] }),
    ];
    for (const busy of busyTabs) {
      for (const tabs of [[busy, idle], [idle, busy]]) {
        for (const sessions of [[], [makeSummary("kimi-session", busy.cwd, 1, "kimi")]]) {
          const entries = buildEntries(sessions, tabs, DEFAULT_WORKSPACE_META);
          expect(entries).toHaveLength(1);
          expect(entries[0]).toMatchObject({ tabId: busy.id, status: busy.id === "pending" ? "pending" : "running" });
        }
      }
    }
    const pending = busyTabs.at(-1)!;
    for (const tabs of [[busyTabs[0], pending], [pending, busyTabs[0]]]) {
      expect(buildEntries([], tabs, DEFAULT_WORKSPACE_META)[0]).toMatchObject({ tabId: "pending", status: "pending" });
    }
  });

  it("matches native session IDs within their harness and retains an unlisted harness's tab", () => {
    const kimi = tab("kimi", {}, { status: "running" });
    const pi = tab("pi", { harness: "pi" });
    const summary = makeSummary("kimi-session", kimi.cwd, 1, "kimi");
    for (const sessions of [[summary], [summary, { ...summary, harness: "pi" as const }]]) {
      const entries = buildEntries(sessions, [kimi, pi], DEFAULT_WORKSPACE_META);
      expect(entries).toHaveLength(2);
      expect(entries.find((entry) => entry.harness === "kimi")).toMatchObject({ tabId: "kimi", status: "running" });
      expect(entries.find((entry) => entry.harness === "pi")).toMatchObject({ tabId: "pi", status: "live" });
    }
  });

  it("uses current activity for an undated running session while leaving idle history undated", () => {
    const active = tab("active", {}, { status: "running" });
    const summary = makeSummary("kimi-session", active.cwd, 0, "kimi");
    expect(buildEntries([summary], [active], DEFAULT_WORKSPACE_META)[0].time).toBe(20);
    expect(buildEntries([summary], [tab("idle")], DEFAULT_WORKSPACE_META)[0].time).toBe(0);
  });

  it("carries completion time across history refresh and reading a reply", () => {
    const finished = tab("done", { unread: true, task: { started: 10, finished: 22 } });
    for (const sessions of [[], [makeSummary("kimi-session", finished.cwd, 1, "kimi")]]) {
      const entry = buildEntries(sessions, [finished], DEFAULT_WORKSPACE_META)[0];
      expect(entry).toMatchObject({ status: "unread", startedAt: 10, finishedAt: 22 });
      if (sessions.length) expect(entry.time).toBe(22);
      expect(buildEntries(sessions, [{ ...finished, unread: false }], DEFAULT_WORKSPACE_META)[0])
        .toMatchObject({ status: "live", finishedAt: 22 });
    }
  });
});

describe("app-store manual project ordering", () => {
  beforeEach(() => {
    stubBrowserGlobals();
    useApp.setState((state) => ({
      sessions: [],
      tabs: {},
      activeTabId: null,
      tasksOpen: false,
      welcomeTab: { ...state.welcomeTab, cwd: "", chat: { ...state.welcomeTab.chat, cwd: "" } },
      sidebarProject: null,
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

  it("persists both folding values and rejects invalid settings independently", () => {
    expect(loadSettings().sessionFold.mode).toBe("off");
    const sessionFold = { mode: "count" as const, days: 14, count: 27 };
    saveSettings({ ...DEFAULT_SETTINGS, sessionFold });
    expect(loadSettings().sessionFold).toEqual(sessionFold);
    saveSettings({ ...DEFAULT_SETTINGS, sessionFold: { ...sessionFold, count: -1 } });
    expect(loadSettings().sessionFold).toEqual({ ...sessionFold, count: DEFAULT_SETTINGS.sessionFold.count });
  });

  it("removes recent and managed projects persistently without touching archived history", async () => {
    const root = "/path/to/empty";
    const other = "/path/to/active";
    const old = makeSummary("old", root, 1);
    useApp.setState(state => ({
      recentProjects: [root, other], sessions: [old, makeSummary("current", other, 2)], sidebarProject: root,
      workspace: { ...state.workspace, archivedIds: ["old"], managedProjects: [root],
        collapsedProjects: [root], manualProjectOrder: [root, other], sidebarView: "cards" },
    }));
    useApp.getState().removeProject(root);
    expect(loadRecentProjects()).toEqual([other]);
    expect(loadWorkspaceMeta()).toMatchObject({
      archivedIds: ["old"], managedProjects: [], manualProjectOrder: [other], collapsedProjects: [],
    });
    expect(useApp.getState().sidebarProject).toBeNull();
    expect(useApp.getState().sessions).toContain(old);
    useApp.getState().removeProject(other);
    expect(useApp.getState().recentProjects).toEqual([other]);
    await startPrimaryNewChat();
    const state = useApp.getState();
    expect(state.tabs[state.activeTabId!].cwd).toBe(other);
    state.addProject(root);
    expect(loadWorkspaceMeta().managedProjects).toEqual([root]);
  });

  it("targets a card even if another project was selected or the draft is already open", () => {
    const state = useApp.getState();
    const cwd = "/path/to/studio";
    state.setSidebarView("cards");
    state.newChat(cwd);
    const draft = useApp.getState().activeTabId;
    state.setSidebarProject("/path/to/other");
    state.setSidebarTab("projects");
    startSidebarChat(cwd, true);
    expect(useApp.getState()).toMatchObject({ activeTabId: draft, sidebarProject: cwd, workspace: { sidebarTab: "active" } });
  });

  it("persists the card layout and creates chats in the filtered project until switching layouts", async () => {
    const state = useApp.getState();
    state.setSidebarTab("archived");
    state.setSidebarView("cards");
    expect(loadWorkspaceMeta()).toMatchObject({ sidebarTab: "active", sidebarView: "cards" });
    state.setSidebarProject("/path/to/chosen");
    await startPrimaryNewChat();
    const { activeTabId, tabs } = useApp.getState();
    expect(activeTabId && tabs[activeTabId]?.cwd).toBe("/path/to/chosen");
    state.setSidebarView("flat");
    expect(useApp.getState().sidebarProject).toBeNull();
    expect(loadWorkspaceMeta().sidebarView).toBe("flat");
  });

  it("resolves the target workspace under All and lets blank new tabs switch workspaces safely", () => {
    const state = useApp.getState();
    state.setSidebarView("cards");
    state.setSidebarProject(null);
    useApp.setState({
      recentProjects: ["/path/to/beta", "/path/to/alpha"],
      sessions: [makeSummary("s-a", "/path/to/alpha", 10)],
    });
    expect(resolvePrimaryNewChatCwd(useApp.getState())).toBe("/path/to/beta");

    state.newChat("/path/to/beta");
    const tabId = useApp.getState().activeTabId!;
    expect(isBlankNewChatTab(useApp.getState().tabs[tabId])).toBe(true);
    state.setDraft("keep my draft");

    // Switching workspace while viewing All keeps sidebarProject null and preserves draft text.
    state.setTabCwd(tabId, "/path/to/alpha");
    expect(useApp.getState().tabs[tabId]).toMatchObject({
      cwd: "/path/to/alpha",
      projectName: "alpha",
      draft: "keep my draft",
      chat: { cwd: "/path/to/alpha" },
    });
    expect(useApp.getState().sidebarProject).toBeNull();
    expect(resolvePrimaryNewChatCwd(useApp.getState())).toBe("/path/to/alpha");

    // When a specific card is selected, switching the blank tab updates the card filter too.
    state.setSidebarProject("/path/to/alpha");
    state.setTabCwd(tabId, "/path/to/beta");
    expect(useApp.getState().sidebarProject).toBe("/path/to/beta");

    // Once a tab has messages or a sessionId, setTabCwd becomes a no-op.
    useApp.setState((prev) => ({
      tabs: {
        ...prev.tabs,
        [tabId]: {
          ...prev.tabs[tabId],
          chat: { ...prev.tabs[tabId].chat, sessionId: "live-1" },
        },
      },
    }));
    expect(isBlankNewChatTab(useApp.getState().tabs[tabId])).toBe(false);
    state.setTabCwd(tabId, "/path/to/alpha");
    expect(useApp.getState().tabs[tabId].cwd).toBe("/path/to/beta");
  });

  it("renders a dismissible error badge in Header when a session has lastError", () => {
    useApp.getState().newChat("/path/to/studio");
    const tabId = useApp.getState().activeTabId!;
    const erroredTab: TabState = {
      ...useApp.getState().tabs[tabId],
      lastError: true,
      task: { error: "usage limit reached", failedAt: 100 },
    };
    const html = renderToStaticMarkup(createElement(Header, { tab: erroredTab }));
    expect(html).toContain('aria-label="清除失败标记"');
    expect(html).toContain("usage limit reached");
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

  it("places newly created or unranked sessions above older manually-ordered history while preserving manual order", () => {
    const entries = [
      makeEntry("old-1", "/p/studio", 1000),
      makeEntry("old-2", "/p/studio", 2000),
      makeEntry("recent-unranked", "/p/studio", 5000),
      makeEntry("brand-new", "/p/studio", 9000),
      makeEntry("undated-unranked", "/p/studio", 0),
    ];

    // Manually-ordered old sessions stay in their manual order, below newly created sessions, above unranked undated items.
    expect(sortEntries(entries, "manual", ["old-1", "old-2"]).map((e) => e.key)).toEqual([
      "brand-new",
      "recent-unranked",
      "old-1",
      "old-2",
      "undated-unranked",
    ]);

    // Dragging an older sibling keeps visual order of newer sessions intact instead of pushing them to the bottom.
    const visual = ["brand-new", "recent-unranked", "old-1", "old-2"];
    expect(reorderManualList(["other-proj", "old-1", "old-2"], "old-2", "old-1", visual)).toEqual([
      "other-proj",
      "brand-new",
      "recent-unranked",
      "old-2",
      "old-1",
    ]);
  });

  it("does not reorder two running sessions when clicking between them via selectTab", () => {
    const baseTime = 1_700_000_000_000;
    const summaryA = makeSummary("sess-a", "/p/studio", baseTime + 10_000);
    const summaryB = makeSummary("sess-b", "/p/studio", baseTime + 20_000);

    useApp.setState((state) => ({
      sessions: [summaryA, summaryB],
      workspace: { ...state.workspace, sidebarSort: "manual", manualOrder: [] },
      tabs: {
        "tab-a": {
          ...state.welcomeTab,
          id: "tab-a",
          cwd: "/p/studio",
          live: true,
          lastActiveAt: baseTime + 10_000,
          updatedAt: baseTime + 10_000,
          chat: { ...state.welcomeTab.chat, cwd: "/p/studio", sessionId: "sess-a", status: "running" },
        },
        "tab-b": {
          ...state.welcomeTab,
          id: "tab-b",
          cwd: "/p/studio",
          live: true,
          lastActiveAt: baseTime + 20_000,
          updatedAt: baseTime + 20_000,
          chat: { ...state.welcomeTab.chat, cwd: "/p/studio", sessionId: "sess-b", status: "running" },
        },
      },
      activeTabId: "tab-b",
    }));

    const orderOf = () => {
      const s = useApp.getState();
      const entries = buildEntries(s.sessions, Object.values(s.tabs), s.workspace);
      return sortEntries(entries, s.workspace.sidebarSort, s.workspace.manualOrder).map((e) => e.key);
    };

    expect(orderOf()).toEqual(["sess-b", "sess-a"]);

    // Clicking session A then session B must not flip their order in manual or recent sort.
    useApp.getState().selectTab("tab-a");
    expect(orderOf()).toEqual(["sess-b", "sess-a"]);

    useApp.getState().setSidebarSort("recent");
    useApp.getState().selectTab("tab-a");
    expect(orderOf()).toEqual(["sess-b", "sess-a"]);
    useApp.getState().selectTab("tab-b");
    expect(orderOf()).toEqual(["sess-b", "sess-a"]);

    // Also verify newChat creates a session at the top above manually-ordered history.
    useApp.setState((s) => ({
      workspace: { ...s.workspace, sidebarSort: "manual", manualOrder: ["sess-a", "sess-b"] },
    }));
    useApp.getState().newChat("/p/studio");
    const afterNew = orderOf();
    expect(afterNew[0]).not.toBe("sess-a");
    expect(afterNew[0]).not.toBe("sess-b");
    expect(afterNew.slice(1)).toEqual(["sess-a", "sess-b"]);
  });

  it("reorders project cards and Archived via moveProjectCard without polluting manualProjectOrder", () => {
    const now = Date.now();
    useApp.setState((state) => ({
      sessions: [
        makeSummary("s-a", "/p/alpha", now - 10_000),
        makeSummary("s-b", "/p/beta", now - 20_000),
        makeSummary("s-c", "/p/gamma", now - 30_000),
        makeSummary("s-old", "/p/alpha", now - 40_000),
      ],
      workspace: {
        ...state.workspace,
        sidebarView: "cards",
        sidebarSort: "manual",
        archivedIds: ["s-old"],
        manualProjectOrder: ["/p/alpha", "/p/beta", "/p/gamma"],
        archivedCardIndex: 0,
      },
    }));

    const seed = [ARCHIVED_CARD_ID, "/p/alpha", "/p/beta", "/p/gamma"];

    // Dragging Archived after beta moves only archivedCardIndex and leaves manualProjectOrder untouched.
    useApp.getState().moveProjectCard(ARCHIVED_CARD_ID, "/p/beta", seed);
    expect(useApp.getState().workspace.manualProjectOrder).toEqual(["/p/alpha", "/p/beta", "/p/gamma"]);
    expect(useApp.getState().workspace.archivedCardIndex).toBe(2);
    expect(loadWorkspaceMeta()).toMatchObject({
      manualProjectOrder: ["/p/alpha", "/p/beta", "/p/gamma"],
      archivedCardIndex: 2,
    });

    // Dragging gamma onto alpha reorders manualProjectOrder and keeps Archived in place.
    useApp.getState().moveProjectCard("/p/gamma", "/p/alpha", ["/p/alpha", "/p/beta", ARCHIVED_CARD_ID, "/p/gamma"]);
    expect(useApp.getState().workspace.manualProjectOrder).toEqual(["/p/gamma", "/p/alpha", "/p/beta"]);
    expect(useApp.getState().workspace.archivedCardIndex).toBe(3);

    // Dragging a project onto Archived updates both manualProjectOrder and archivedCardIndex cleanly.
    useApp.getState().moveProjectCard("/p/beta", ARCHIVED_CARD_ID, [ARCHIVED_CARD_ID, "/p/gamma", "/p/alpha", "/p/beta"]);
    expect(useApp.getState().workspace.manualProjectOrder).toEqual(["/p/beta", "/p/gamma", "/p/alpha"]);
    expect(useApp.getState().workspace.archivedCardIndex).toBe(1);
    expect(useApp.getState().workspace.manualProjectOrder).not.toContain(ARCHIVED_CARD_ID);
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
    const body = { style: { cursor: "", userSelect: "" }, dataset: {} as Record<string, string | undefined> };
    vi.stubGlobal("document", { body });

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
    expect("helmDragging" in body.dataset).toBe(false);
    expect(body.style.cursor).toBe("");

    // Cross threshold starts slider drag
    emit("mousemove", { clientX: 20, clientY: 72 });
    expect(events).toEqual(["start:12"]);
    expect(body.dataset.helmDragging).toBe("true");
    expect(body.style.cursor).toBe("grabbing");

    // Drag up above "a"'s midpoint (15) -> target index becomes 0
    emit("mousemove", { clientX: 20, clientY: 10 });
    expect(events).toEqual(["start:12", "move:10", "target:0"]);
    expect(previewOrder).toEqual(["c", "a", "b"]);

    // Staying at y = 10 does not oscillate back ("a" shifted to 34..64, midpoint 49)
    emit("mousemove", { clientX: 20, clientY: 10 });
    expect(events).toEqual(["start:12", "move:10", "target:0", "move:10"]);

    emit("mouseup", {});
    expect(events).toEqual(["start:12", "move:10", "target:0", "move:10", "commit:0", "end"]);
    expect("helmDragging" in body.dataset).toBe(false);
    expect(body.style.cursor).toBe("");

    let prevented = false;
    let stopped = false;
    emit("click", {
      preventDefault: () => { prevented = true; },
      stopPropagation: () => { stopped = true; },
    });
    expect(prevented).toBe(true);
    expect(stopped).toBe(true);
  });

  it("handles a single mousemove followed by a drop after the source shrinks", () => {
    const listeners = new Map<string, (event: unknown) => void>();
    vi.stubGlobal("window", {
      addEventListener: (name: string, fn: (event: unknown) => void) => listeners.set(name, fn),
      removeEventListener: (name: string) => listeners.delete(name),
      getSelection: () => null,
    });
    vi.stubGlobal("document", { body: { style: {}, dataset: {} } });
    const row = (top: number) => ({
      getBoundingClientRect: () => ({ top, height: 30, left: 0, width: 200 }),
    }) as HTMLElement;
    const onCommit = vi.fn();
    let nextTop = 200;
    startListReorderDrag({ clientX: 10, clientY: 10, button: 0 }, {
      sourceId: "a",
      sourceIndex: 0,
      sourceElement: row(0),
      getItems: () => [{ id: "a", element: row(0) }, { id: "b", element: row(nextTop) }],
      onDragStart: vi.fn(),
      onPointerMove: vi.fn(),
      onTargetIndexChange: vi.fn(),
      onCommit,
      onEnd: vi.fn(),
    });
    listeners.get("mousemove")!({ clientX: 10, clientY: 80 });
    nextTop = 40;
    listeners.get("mouseup")!({});
    expect(onCommit).toHaveBeenCalledWith(1);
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
    const body = { style: { cursor: "", userSelect: "" }, dataset: {} as Record<string, string | undefined> };
    vi.stubGlobal("document", { body });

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
    expect(body.dataset.helmDragging).toBe("true");
    for (const fn of [...(listeners.get("mousemove") ?? [])]) fn({ clientX: 10, clientY: 10 });
    for (const fn of [...(listeners.get("keydown") ?? [])]) fn({ key: "Escape" });

    expect(events).toEqual(["start", "target:0", "end"]);
    expect("helmDragging" in body.dataset).toBe(false);
    expect(body.style.cursor).toBe("");
  });

  it("clears body.dataset.helmDragging on blur and programmatic cancel, and never sets it before threshold", () => {
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const emit = (type: string, event: unknown) => {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
    };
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
    const body = { style: { cursor: "default", userSelect: "" }, dataset: {} as Record<string, string | undefined> };
    vi.stubGlobal("document", { body });

    const el = (top: number) =>
      ({
        getBoundingClientRect: () => ({ top, bottom: top + 30, left: 0, width: 200, height: 30 }),
      }) as unknown as HTMLElement;

    const elA = el(0);
    const elB = el(34);
    const start = (onEnd: () => void) =>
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
          onDragStart: () => undefined,
          onPointerMove: () => undefined,
          onTargetIndexChange: () => undefined,
          onCommit: () => undefined,
          onEnd,
        },
      );

    // Sub-threshold mouseup never touches helmDragging or cursor.
    const onEndSub = vi.fn();
    start(onEndSub);
    emit("mousemove", { clientX: 11, clientY: 51 });
    expect("helmDragging" in body.dataset).toBe(false);
    expect(body.style.cursor).toBe("default");
    emit("mouseup", {});
    expect("helmDragging" in body.dataset).toBe(false);
    expect(body.style.cursor).toBe("default");
    expect(onEndSub).not.toHaveBeenCalled();

    // Window blur cleans up active drag.
    const onEndBlur = vi.fn();
    start(onEndBlur);
    emit("mousemove", { clientX: 10, clientY: 40 });
    expect(body.dataset.helmDragging).toBe("true");
    expect(body.style.cursor).toBe("grabbing");
    emit("blur", {});
    expect("helmDragging" in body.dataset).toBe(false);
    expect(body.style.cursor).toBe("default");
    expect(onEndBlur).toHaveBeenCalledTimes(1);

    // Programmatic cancel cleans up active drag.
    const onEndCancel = vi.fn();
    const cancel = start(onEndCancel);
    emit("mousemove", { clientX: 10, clientY: 40 });
    expect(body.dataset.helmDragging).toBe("true");
    cancel();
    expect("helmDragging" in body.dataset).toBe(false);
    expect(body.style.cursor).toBe("default");
    expect(onEndCancel).toHaveBeenCalledTimes(1);
  });

  function dragRows(tops: number[], height: number, from: number, grab: number, render = true) {
    const listeners = new Map<string, (event: unknown) => void>();
    vi.stubGlobal("window", {
      addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
      removeEventListener: (type: string) => listeners.delete(type),
      getSelection: () => null,
    });
    vi.stubGlobal("document", { body: { style: {}, dataset: {} } });

    const ids = tops.map((_, i) => String(i));
    let order = ids;
    const items = () => order.map((id, i) => ({
      id,
      element: {
        getBoundingClientRect: () => ({ top: tops[i], height, left: 0, width: 240 }),
      } as HTMLElement,
    }));
    const targets: number[] = [];
    const commit = vi.fn();
    startListReorderDrag({ clientX: 10, clientY: tops[from] + grab, button: 0 }, {
      sourceId: ids[from],
      sourceIndex: from,
      sourceElement: items()[from].element,
      getItems: items,
      onDragStart: vi.fn(),
      onPointerMove: vi.fn(),
      onTargetIndexChange: (index) => {
        targets.push(index);
        if (render) order = applyPreviewOrder(ids, from, index);
      },
      onCommit: commit,
      onEnd: vi.fn(),
    });
    const emit = (type: string, top: number) => listeners.get(type)!({ clientX: 10, clientY: top + grab });
    return {
      targets, commit,
      move: (top: number) => emit("mousemove", top),
      drop: (top: number) => emit("mouseup", top),
    };
  }

  it.each([0, 28, 56])("uses the moving edge in both directions with a %ipx grab offset", (grab) => {
    const up = dragRows([0, 64], 56, 1, grab);
    up.move(26);
    expect(up.targets).toEqual([]);
    up.move(23);
    expect(up.targets).toEqual([0]);
    up.move(26);
    up.drop(26);
    expect(up.targets).toEqual([0]);
    expect(up.commit).toHaveBeenCalledWith(0);

    const down = dragRows([0, 64], 56, 0, grab);
    down.move(38);
    expect(down.targets).toEqual([]);
    down.move(41);
    expect(down.targets).toEqual([1]);
    down.move(38);
    down.drop(38);
    expect(down.targets).toEqual([1]);
    expect(down.commit).toHaveBeenCalledWith(1);
  });

  it("tracks reversals, skipped rows and the final drop before the preview renders", () => {
    const drag = dragRows([0, 34, 68, 102], 30, 3, 15, false);
    drag.move(75);
    drag.move(75);
    expect(drag.targets).toEqual([2]);
    drag.move(95);
    drag.move(40);
    drag.drop(5);
    expect(drag.targets).toEqual([2, 3, 1, 0]);
    expect(drag.commit).toHaveBeenCalledWith(0);
  });

  it("excludes expanded file lists from the placeholder height during a quick reversal", () => {
    const drag = dragRows([0, 300, 500], 56, 2, 50, false);
    drag.move(320);
    drag.move(338);
    drag.drop(338);
    expect(drag.targets).toEqual([1, 2]);
    expect(drag.commit).not.toHaveBeenCalled();
  });
});

describe("grid-drag 2D card reorder", () => {
  // Layout matching a 2-column workspace card grid with fixed All at row 0 col 0:
  // Row 0: [ All (fixed) ]   [ slot 0: (126, 0) ]
  // Row 1: [ slot 1: (0,52)] [ slot 2: (126,52) ]
  // Row 2: [ slot 3: (0,104)] (empty trailing cell)
  const slotRects = [
    { left: 126, right: 246, top: 0, bottom: 46, width: 120, height: 46 },
    { left: 0, right: 120, top: 52, bottom: 98, width: 120, height: 46 },
    { left: 126, right: 246, top: 52, bottom: 98, width: 120, height: 46 },
    { left: 0, right: 120, top: 104, bottom: 150, width: 120, height: 46 },
  ];

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("picks targets across rows and columns with hysteresis and handles partial first and last rows", () => {
    // Dragging slot 0 over fixed All (row 0 col 0) keeps slot 0.
    expect(computeGridTargetIndex(60, 23, slotRects, 0)).toBe(0);
    // Dragging slot 1 up over fixed All targets slot 0 (first movable slot).
    expect(computeGridTargetIndex(60, 23, slotRects, 1)).toBe(0);
    // Dragging slot 0 down-left into slot 1 vs down-right into slot 2.
    expect(computeGridTargetIndex(60, 75, slotRects, 0)).toBe(1);
    expect(computeGridTargetIndex(186, 75, slotRects, 0)).toBe(2);
    // Dragging into the empty trailing cell (row 2 col 1) targets the final slot (3).
    expect(computeGridTargetIndex(186, 127, slotRects, 0)).toBe(3);
    // Hysteresis dead band across horizontal midpoint (123) prevents flicker.
    expect(computeGridTargetIndex(125, 75, slotRects, 1)).toBe(1);
    expect(computeGridTargetIndex(128, 75, slotRects, 1)).toBe(2);
    expect(computeGridTargetIndex(121, 75, slotRects, 2)).toBe(2);
    expect(computeGridTargetIndex(118, 75, slotRects, 2)).toBe(1);
  });

  it("commits 2D card drags, blocks synthetic post-drop click, and cancels cleanly on Escape", () => {
    const listeners = new Map<string, (event: unknown) => void>();
    const body = { style: { cursor: "default", userSelect: "auto" }, dataset: {} as Record<string, string> };
    vi.stubGlobal("window", {
      addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
      removeEventListener: (type: string) => listeners.delete(type),
      getSelection: () => null,
    });
    vi.stubGlobal("document", { body });

    const ids = ["archived", "a", "b", "c"];
    let order = ids;
    const getItems = () => order.map((id, idx) => ({
      id,
      element: { getBoundingClientRect: () => slotRects[idx] } as HTMLElement,
    }));

    const onCommit = vi.fn();
    const onEnd = vi.fn();
    startGridReorderDrag({ clientX: 186, clientY: 23, button: 0 }, {
      sourceId: "archived",
      sourceIndex: 0,
      sourceElement: getItems()[0].element,
      getItems,
      onDragStart: vi.fn(),
      onPointerMove: vi.fn(),
      onTargetIndexChange: (targetIndex) => { order = applyPreviewOrder(ids, 0, targetIndex); },
      onCommit,
      onEnd,
    });

    // Drag Archived from slot 0 (186, 23) to slot 2 (186, 75) and drop.
    listeners.get("mousemove")!({ clientX: 186, clientY: 75 });
    expect(body.dataset.helmDragging).toBe("true");
    listeners.get("mouseup")!({ clientX: 186, clientY: 75 });
    expect(onCommit).toHaveBeenCalledWith(2);
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect("helmDragging" in body.dataset).toBe(false);

    // Capture click listener suppresses accidental click right after drop.
    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    listeners.get("click")?.({ preventDefault, stopPropagation });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(stopPropagation).toHaveBeenCalledTimes(1);

    // Escape cancels without committing.
    order = ids;
    const onCommitEsc = vi.fn();
    const onEndEsc = vi.fn();
    startGridReorderDrag({ clientX: 60, clientY: 127, button: 0 }, {
      sourceId: "c",
      sourceIndex: 3,
      sourceElement: getItems()[3].element,
      getItems,
      onDragStart: vi.fn(),
      onPointerMove: vi.fn(),
      onTargetIndexChange: (targetIndex) => { order = applyPreviewOrder(ids, 3, targetIndex); },
      onCommit: onCommitEsc,
      onEnd: onEndEsc,
    });
    listeners.get("mousemove")!({ clientX: 60, clientY: 75 });
    listeners.get("keydown")!({ key: "Escape" });
    expect(onCommitEsc).not.toHaveBeenCalled();
    expect(onEndEsc).toHaveBeenCalledTimes(1);
    expect("helmDragging" in body.dataset).toBe(false);
  });
});

describe("sliceVisibleSessions", () => {
  const items = Array.from({ length: 10 }, (_, i) => `s${i + 1}`);

  it("does not fold lists at or below limit + 1", () => {
    const six = items.slice(0, 6);
    expect(sliceVisibleSessions(six, { limit: 5 })).toEqual({
      visible: six,
      hiddenCount: 0,
      expanded: false,
      canToggle: false,
    });
  });

  it("folds long lists to limit and tracks remaining count", () => {
    expect(sliceVisibleSessions(items, { limit: 5 })).toEqual({
      visible: ["s1", "s2", "s3", "s4", "s5"],
      hiddenCount: 5,
      expanded: false,
      canToggle: true,
    });
  });

  it("expands automatically when the active session sits past limit unless explicitly collapsed", () => {
    expect(sliceVisibleSessions(items, { limit: 5, activeIndex: 7 })).toEqual({
      visible: items,
      hiddenCount: 0,
      expanded: true,
      canToggle: true,
    });
    expect(sliceVisibleSessions(items, { limit: 5, activeIndex: 7, expandedState: false })).toEqual({
      visible: ["s1", "s2", "s3", "s4", "s5"],
      hiddenCount: 5,
      expanded: false,
      canToggle: true,
    });
  });

  it("always shows all entries without toggle when searching", () => {
    expect(sliceVisibleSessions(items, { limit: 5, forceExpand: true })).toEqual({
      visible: items,
      hiddenCount: 0,
      expanded: false,
      canToggle: false,
    });
  });
});
