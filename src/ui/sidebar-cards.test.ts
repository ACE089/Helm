import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "../bridge/mock";
import type { Bridge, SessionEventPayload, SessionSummary } from "../bridge/types";
import { createChatState } from "../chat/reducer";
import { DEFAULT_WORKSPACE_META } from "../settings";
import { buildEntries } from "../sidebar-order";
import { groupOf, isRestoringSession, readTasks, snapshot, TASK_STORAGE } from "../tasks";
import { buildProjectCards, cardSections } from "./sidebar-cards";
import { SidebarStatus } from "./SidebarStatus";

const mockBridge = createMockBridge("default");
let emitSessionEvent: ((payload: SessionEventPayload) => void) | null = null;

vi.mock("../bridge", () => ({
  bridge: new Proxy({} as Bridge, {
    get(_target, property) {
      if (property === "onSessionEvent") {
        return async (cb: (payload: SessionEventPayload) => void) => {
          emitSessionEvent = cb;
          return mockBridge.onSessionEvent(cb);
        };
      }
      return mockBridge[property as keyof Bridge];
    },
  }),
}));

import { useApp, type TabState } from "../app-store";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 40));

describe("session restore status and ProjectCards date stability", () => {
  const storage = new Map<string, string>();
  const now = new Date(2026, 4, 15, 14, 0, 0).getTime();
  const yesterday = new Date(2026, 4, 14, 18, 30, 0).getTime();
  const todayEarlier = new Date(2026, 4, 15, 9, 15, 0).getTime();

  beforeAll(async () => {
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    vi.stubGlobal("window", { location: { search: "" }, matchMedia: () => ({ matches: false }) });
    vi.stubGlobal("document", { visibilityState: "hidden", documentElement: { dataset: {} } });
    await useApp.getState().boot();
  });

  afterAll(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    storage.clear();
    useApp.setState((state) => ({
      sessions: [],
      tabs: {},
      activeTabId: null,
      tasksOpen: false,
      recentProjects: [],
      workspace: { ...DEFAULT_WORKSPACE_META, sidebarView: "cards", sidebarSort: "recent" },
      harnessStatuses: {
        ...state.harnessStatuses,
        antigravity: {
          id: "antigravity",
          label: "Antigravity",
          installed: true,
          binPath: "/mock/agy",
          version: "1.0.0",
        },
      },
    }));
  });

  const makeTab = (patch: Partial<TabState> = {}, chatPatch: Partial<TabState["chat"]> = {}): TabState => ({
    ...useApp.getState().welcomeTab,
    id: "tab-restore",
    harness: "antigravity",
    cwd: "/path/to/demo-app",
    projectName: "demo-app",
    title: "Yesterday session",
    live: true,
    restoring: true,
    lastActiveAt: now,
    updatedAt: yesterday,
    unread: false,
    lastError: false,
    startingPrompt: null,
    injectedPrompts: [],
    queuedPrompts: [],
    ...patch,
    chat: createChatState({
      cwd: "/path/to/demo-app",
      harness: "antigravity",
      sessionId: "agy-yesterday",
      status: "starting",
      acp: {
        configOptions: [],
        commands: [],
        supportsImages: true,
        replay: { baseCount: 0, items: [], subagents: {} },
      },
      ...chatPatch,
    }),
  });

  const yesterdaySummary: SessionSummary = {
    id: "agy-yesterday",
    path: "",
    cwd: "/path/to/demo-app",
    projectName: "demo-app",
    title: "Yesterday session",
    modifiedAtMs: yesterday,
    harness: "antigravity",
  };

  const todaySummary: SessionSummary = {
    id: "agy-today",
    path: "",
    cwd: "/path/to/demo-app",
    projectName: "demo-app",
    title: "Today session",
    modifiedAtMs: todayEarlier,
    harness: "antigravity",
  };

  it("does not show the running circle or move a restoring yesterday session out of Yesterday in ProjectCards", () => {
    const restoringTab = makeTab();
    expect(isRestoringSession(restoringTab)).toBe(true);
    expect(groupOf(restoringTab)).toBeUndefined();

    const entries = buildEntries([todaySummary, yesterdaySummary], [restoringTab], DEFAULT_WORKSPACE_META);
    const restoredEntry = entries.find((e) => e.key === "agy-yesterday")!;
    expect(restoredEntry.status).toBe("live");
    expect(restoredEntry.time).toBe(yesterday);

    // Sidebar row status renders the relative timestamp, NOT the running particle circle.
    const statusHtml = renderToStaticMarkup(createElement(SidebarStatus, { entry: restoredEntry }, "昨天"));
    expect(statusHtml).toBe("昨天");
    expect(statusHtml).not.toContain("sidebar-particles");
    expect(statusHtml).not.toContain("sidebar-state");

    // ProjectCards badges do not mark the workspace as running while restoring history.
    const cards = buildProjectCards(["/path/to/demo-app"], entries, DEFAULT_WORKSPACE_META);
    expect(cards.every((card) => card.summary === null)).toBe(true);

    // Date sections keep the session inside Yesterday with no temporary Working/Today jump.
    const sections = cardSections(entries, now);
    expect(sections.map(([id, section]) => [id, section.entries.map((e) => e.key)])).toEqual([
      ["today", ["agy-today"]],
      ["yesterday", ["agy-yesterday"]],
    ]);
  });

  it("also suppresses the running circle during replay-only restore or idle mode-switch reconnect", () => {
    const replayOnly = makeTab({ restoring: false });
    expect(isRestoringSession(replayOnly)).toBe(true);
    expect(groupOf(replayOnly)).toBeUndefined();

    const modeSwitchReconnect = makeTab({ restoring: true }, { acp: undefined });
    expect(isRestoringSession(modeSwitchReconnect)).toBe(true);
    expect(groupOf(modeSwitchReconnect)).toBeUndefined();
  });

  it("shows the running indicator and Working bucket once a real prompt turn begins", () => {
    const sendingTab = makeTab({
      restoring: false,
      sending: "waiting",
      startingPrompt: "Continue the implementation",
      task: { started: now },
      updatedAt: now,
    });
    expect(isRestoringSession(sendingTab)).toBe(false);
    expect(groupOf(sendingTab)).toBe("running");

    const entries = buildEntries([todaySummary, yesterdaySummary], [sendingTab], DEFAULT_WORKSPACE_META);
    const activeEntry = entries.find((e) => e.key === "agy-yesterday")!;
    expect(activeEntry.status).toBe("running");

    const statusHtml = renderToStaticMarkup(createElement(SidebarStatus, { entry: activeEntry }, "昨天"));
    expect(statusHtml).toContain("sidebar-particles");
    expect(statusHtml).toContain("运行中");

    const cards = buildProjectCards(["/path/to/demo-app"], entries, DEFAULT_WORKSPACE_META);
    expect(cards.find((card) => card.cwd === "/path/to/demo-app")?.summary).toEqual({
      status: "running",
      count: 1,
      harness: "antigravity",
    });

    const sections = cardSections(entries, now);
    expect(sections.map(([id, section]) => [id, section.entries.map((e) => e.key)])).toEqual([
      ["working", ["agy-yesterday"]],
      ["today", ["agy-today"]],
    ]);
  });

  it("preserves historical updatedAt in persisted task snapshots instead of substituting lastActiveAt", () => {
    const unreadYesterdayTab = makeTab(
      {
        restoring: false,
        live: false,
        unread: true,
        lastActiveAt: now,
        updatedAt: yesterday,
        task: { completed: [{ at: yesterday, summary: "Done", turnIndex: 1 }] },
      },
      { status: "idle", acp: undefined },
    );
    const saved = snapshot(unreadYesterdayTab);
    expect(saved?.updatedAt).toBe(yesterday);
    expect(saved?.lastActiveAt).toBe(now);

    storage.set(TASK_STORAGE, JSON.stringify([saved]));
    const loaded = readTasks();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].updatedAt).toBe(yesterday);
  });

  it("keeps a yesterday ACP session quiet and in Yesterday throughout openSession -> acp_ready, then marks it running on send", async () => {
    const gate = deferred<void>();
    vi.spyOn(mockBridge, "acpStart").mockImplementation(() => gate.promise);
    vi.spyOn(mockBridge, "acpPrompt").mockResolvedValue(undefined);
    vi.spyOn(mockBridge, "acpStopWait").mockResolvedValue(true);

    useApp.setState({ sessions: [todaySummary, yesterdaySummary] });

    const opening = useApp.getState().openSession(yesterdaySummary);
    await vi.waitFor(() => {
      const id = useApp.getState().activeTabId;
      expect(id && useApp.getState().tabs[id]?.chat.status).toBe("starting");
    });

    const tabId = useApp.getState().activeTabId!;
    const duringRestore = useApp.getState();
    expect(duringRestore.tabs[tabId].restoring).toBe(true);
    expect(duringRestore.tabs[tabId].updatedAt).toBe(yesterday);

    const midEntries = buildEntries(duringRestore.sessions, Object.values(duringRestore.tabs), duringRestore.workspace);
    const midEntry = midEntries.find((e) => e.key === "agy-yesterday")!;
    expect(midEntry.status).toBe("live");
    expect(midEntry.time).toBe(yesterday);
    expect(cardSections(midEntries, now).map(([id, s]) => [id, s.entries.map((e) => e.key)])).toEqual([
      ["today", ["agy-today"]],
      ["yesterday", ["agy-yesterday"]],
    ]);
    expect(
      buildProjectCards(["/path/to/demo-app"], midEntries, duringRestore.workspace).every((c) => c.summary === null),
    ).toBe(true);

    // Finish restore: status stays live, timestamp and Yesterday section stay completely stable.
    gate.resolve();
    await opening;
    emitSessionEvent?.({
      tabId,
      event: {
        kind: "acp_ready",
        sessionId: "agy-yesterday",
        loaded: true,
        agentName: "Antigravity",
        agentVersion: "1.0.0",
        configOptions: [],
        supportsImages: true,
      },
    });
    await flush();

    const afterRestore = useApp.getState();
    expect(afterRestore.tabs[tabId].chat.status).toBe("idle");
    expect(afterRestore.tabs[tabId].restoring).toBe(false);
    const readyEntries = buildEntries(afterRestore.sessions, Object.values(afterRestore.tabs), afterRestore.workspace);
    expect(readyEntries.find((e) => e.key === "agy-yesterday")).toMatchObject({ status: "live", time: yesterday });
    expect(cardSections(readyEntries, now).map(([id, s]) => [id, s.entries.map((e) => e.key)])).toEqual([
      ["today", ["agy-today"]],
      ["yesterday", ["agy-yesterday"]],
    ]);

    // Sending a genuine new prompt flips it to running and moves it to Working.
    const promptGate = deferred<void>();
    vi.spyOn(mockBridge, "acpPrompt").mockImplementationOnce(() => promptGate.promise);
    useApp.getState().setDraft("Run follow-up check");
    const sending = useApp.getState().send();
    await vi.waitFor(() => {
      expect(useApp.getState().tabs[tabId].chat.status).toBe("running");
    });

    const runningState = useApp.getState();
    const runningEntries = buildEntries(runningState.sessions, Object.values(runningState.tabs), runningState.workspace);
    expect(runningEntries.find((e) => e.key === "agy-yesterday")?.status).toBe("running");
    expect(cardSections(runningEntries, now).map(([id, s]) => [id, s.entries.map((e) => e.key)])).toEqual([
      ["working", ["agy-yesterday"]],
      ["today", ["agy-today"]],
    ]);
    expect(
      buildProjectCards(["/path/to/demo-app"], runningEntries, runningState.workspace).find(
        (c) => c.cwd === "/path/to/demo-app",
      )?.summary,
    ).toEqual({ status: "running", count: 1, harness: "antigravity" });

    promptGate.resolve();
    await sending;
    await useApp.getState().stopProcess(tabId);
  });

  it("keeps a restored placeholder ACP session quiet and in Yesterday during selectTab -> restoreHistory", async () => {
    const gate = deferred<void>();
    vi.spyOn(mockBridge, "acpStart").mockImplementation(() => gate.promise);
    vi.spyOn(mockBridge, "acpStopWait").mockResolvedValue(true);

    const placeholder = makeTab(
      {
        id: "tab-placeholder",
        live: false,
        restoring: false,
        task: { restored: true, paused: true },
        updatedAt: yesterday,
        lastActiveAt: yesterday,
      },
      { status: "idle", acp: undefined },
    );

    useApp.setState({
      sessions: [todaySummary, yesterdaySummary],
      tabs: { "tab-placeholder": placeholder },
      activeTabId: null,
    });

    useApp.getState().selectTab("tab-placeholder");
    await vi.waitFor(() => {
      expect(useApp.getState().tabs["tab-placeholder"]?.chat.status).toBe("starting");
    });

    const during = useApp.getState();
    expect(during.tabs["tab-placeholder"].restoring).toBe(true);
    const midEntries = buildEntries(during.sessions, Object.values(during.tabs), during.workspace);
    expect(midEntries.find((e) => e.key === "agy-yesterday")).toMatchObject({
      status: "live",
      time: yesterday,
    });
    expect(cardSections(midEntries, now).map(([id, s]) => [id, s.entries.map((e) => e.key)])).toEqual([
      ["today", ["agy-today"]],
      ["yesterday", ["agy-yesterday"]],
    ]);

    gate.resolve();
    emitSessionEvent?.({
      tabId: "tab-placeholder",
      event: {
        kind: "acp_ready",
        sessionId: "agy-yesterday",
        loaded: true,
        agentName: "Antigravity",
        agentVersion: "1.0.0",
        configOptions: [],
        supportsImages: true,
      },
    });
    await flush();

    const after = useApp.getState();
    expect(after.tabs["tab-placeholder"].chat.status).toBe("idle");
    expect(after.tabs["tab-placeholder"].restoring).toBe(false);
    expect(after.tabs["tab-placeholder"].task?.restored).toBe(false);
    await useApp.getState().stopProcess("tab-placeholder");
  });
});
