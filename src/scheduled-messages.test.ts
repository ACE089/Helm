import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "./bridge/mock";
import type { Bridge, GuardStatus, PluginInfo, SessionSummary } from "./bridge/types";
import type { ScheduleInput, ScheduledMessage } from "./schedule";

const mockBridge = createMockBridge("default");
vi.mock("./bridge", () => ({
  bridge: new Proxy({} as Bridge, { get: (_, key) => mockBridge[key as keyof Bridge] }),
}));

import { useApp } from "./app-store";
import * as scheduleStore from "./scheduled-messages";
import {
  deleteSchedule,
  installSchedules,
  loadSchedules,
  openScheduledChat,
  pauseSchedule,
  runDueMessages,
  saveSchedule,
  useSchedules,
} from "./scheduled-messages";
import { ScheduleEditor } from "./ui/ScheduleEditor";
import { SchedulesPage } from "./ui/SchedulesPage";

const STORAGE_KEY = "helm.scheduled-messages.v1";
const storage = new Map<string, string>();
const windowListeners = new Map<string, Set<() => void>>();
const documentListeners = new Map<string, Set<() => void>>();

function makeGuard(overrides: Partial<GuardStatus> = {}): GuardStatus {
  return {
    reachable: true,
    gateOpen: true,
    gateCode: "open",
    reason: null,
    paused: false,
    exitCountry: null,
    timezone: null,
    leaseRemainingSec: 600,
    leaseDurationSec: 600,
    guardVersion: "1.0.0",
    claudeBin: "/usr/local/bin/claude",
    canLaunch: true,
    ...overrides,
  };
}

function makeInput(overrides: Partial<ScheduleInput> = {}): ScheduleInput {
  return {
    title: "Morning check",
    message: "Check recent commits and summarize risks.",
    cwd: "/path/to/workspace",
    runtime: {
      harness: "claude",
      mode: "default",
      model: null,
      effort: null,
      acpConfig: {},
    },
    rule: { frequency: "once", at: new Date(2026, 6, 1, 9, 0).getTime() },
    ...overrides,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for condition");
}

beforeAll(async () => {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("window", {
    location: { search: "" },
    matchMedia: () => ({ matches: false }),
    addEventListener: (event: string, fn: () => void) => {
      if (!windowListeners.has(event)) windowListeners.set(event, new Set());
      windowListeners.get(event)!.add(fn);
    },
    removeEventListener: (event: string, fn: () => void) => {
      windowListeners.get(event)?.delete(fn);
    },
  });
  vi.stubGlobal("document", {
    visibilityState: "hidden",
    hasFocus: () => true,
    documentElement: { dataset: {} },
    addEventListener: (event: string, fn: () => void) => {
      if (!documentListeners.has(event)) documentListeners.set(event, new Set());
      documentListeners.get(event)!.add(fn);
    },
    removeEventListener: (event: string, fn: () => void) => {
      documentListeners.get(event)?.delete(fn);
    },
  });
  await useApp.getState().boot();
});

beforeEach(() => {
  storage.delete(STORAGE_KEY);
  useSchedules.setState({ plans: [], ready: false, storageError: false });
  useApp.setState((state) => ({
    tabs: {},
    sideChats: {},
    rightPanels: {},
    activeTabId: null,
    tasksOpen: false,
    toast: null,
    booted: true,
    switchingGuard: false,
    guardEnabled: true,
    guard: makeGuard(),
    plugins: [],
    pluginsLoaded: true,
    detectingHarnesses: false,
    settings: { ...state.settings, maxLiveProcesses: 3 },
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  useApp.getState().dismissToast();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe("scheduled messages store & lifecycle", () => {
  it("saves, edits, pauses, rejects past one-off resume, and deletes plans", () => {
    expect(loadSchedules()).toBe(true);
    const now = new Date(2026, 6, 1, 8, 0).getTime();
    const fireAt = new Date(2026, 6, 1, 9, 0).getTime();

    expect(saveSchedule(makeInput({ rule: { frequency: "once", at: fireAt } }), undefined, now)).toBe(true);
    const created = useSchedules.getState().plans[0];
    expect(created.status).toBe("active");

    expect(pauseSchedule(created.id, true, now + 1_000)).toBe(true);
    expect(useSchedules.getState().plans[0].status).toBe("paused");

    // Trying to resume a one-off plan after its time has passed fails with a warning toast.
    expect(pauseSchedule(created.id, false, fireAt + 60_000)).toBe(false);
    expect(useSchedules.getState().plans[0].status).toBe("paused");
    expect(useApp.getState().toast?.level).toBe("warn");

    // Editing updates the schedule while preserving paused state.
    expect(saveSchedule(makeInput({ title: "Updated check", rule: { frequency: "daily", time: "10:00" } }), created.id, fireAt + 60_000)).toBe(true);
    expect(useSchedules.getState().plans[0].title).toBe("Updated check");
    expect(useSchedules.getState().plans[0].status).toBe("paused");

    expect(pauseSchedule(created.id, false, fireAt + 60_000)).toBe(true);
    expect(useSchedules.getState().plans[0].status).toBe("active");

    expect(deleteSchedule(created.id)).toBe(true);
    expect(useSchedules.getState().plans).toEqual([]);
  });

  it("marks leftover running runs as interrupted on startup and fails closed on corrupt storage", () => {
    const plan: ScheduledMessage = {
      ...makeInput({ rule: { frequency: "daily", time: "09:00" } }),
      id: "plan-crash",
      status: "active",
      cursor: new Date(2026, 6, 1, 9, 0).getTime(),
      runs: [{
        at: new Date(2026, 6, 1, 9, 0).getTime(),
        tabId: "tab-old",
        cwd: "/path/to/workspace",
        harness: "claude",
        status: "running",
      }],
    };
    storage.set(STORAGE_KEY, JSON.stringify([plan]));
    expect(loadSchedules()).toBe(true);
    expect(useSchedules.getState().plans[0].runs[0].status).toBe("interrupted");

    storage.set(STORAGE_KEY, "{broken json");
    expect(loadSchedules()).toBe(false);
    expect(useSchedules.getState().storageError).toBe(true);
  });

  it("fires a due message in a new tab without disturbing the active tab, captures sessionId, and opens the chat", async () => {
    vi.spyOn(mockBridge, "waitForScheduleMinute").mockImplementation(() => new Promise(() => {}));
    const dispose = installSchedules();
    try {
      // Set up an active foreground tab with an unsent draft.
      const activeId = "tab-foreground";
      useApp.setState({
        tabs: {
          [activeId]: {
            ...useApp.getState().welcomeTab,
            id: activeId,
            cwd: "/path/to/other",
            draft: "User draft in progress",
          },
        },
        activeTabId: activeId,
      });

      const createdAt = new Date(2026, 6, 1, 8, 50).getTime();
      const dueTime = new Date(2026, 6, 1, 9, 0).getTime();
      expect(saveSchedule(makeInput({ rule: { frequency: "once", at: dueTime } }), undefined, createdAt)).toBe(true);

      // Fire after multiple hours of downtime — claims once and completes the one-off plan.
      runDueMessages(dueTime + 3_600_000);
      const claimed = useSchedules.getState().plans[0];
      expect(claimed.status).toBe("completed");
      expect(claimed.runs).toHaveLength(1);
      expect(claimed.runs[0].status).toBe("running");

      // Foreground tab and draft stay completely untouched.
      expect(useApp.getState().activeTabId).toBe(activeId);
      expect(useApp.getState().tabs[activeId].draft).toBe("User draft in progress");

      // Approve the mock CLI permission prompt just like an interactive session.
      const runTabId = claimed.runs[0].tabId;
      await waitFor(() => (useApp.getState().tabs[runTabId]?.chat.pending.length ?? 0) > 0);
      const pending = useApp.getState().tabs[runTabId].chat.pending[0];
      await useApp.getState().respond(pending.requestId, { behavior: "allow" }, false, runTabId);

      await waitFor(() => useSchedules.getState().plans[0].runs[0].status === "completed");
      const finishedRun = useSchedules.getState().plans[0].runs[0];
      expect(finishedRun.sessionId).toBeTruthy();
      expect(useApp.getState().tabs[finishedRun.tabId]).toBeTruthy();

      // Opening the run focuses the live tab.
      await openScheduledChat(finishedRun);
      expect(useApp.getState().activeTabId).toBe(finishedRun.tabId);

      // Even after closing the tab and omitting harness on a Claude SessionSummary, openScheduledChat reopens it.
      const legacySummary = {
        id: finishedRun.sessionId!,
        path: "/path/to/sessions/scheduled.jsonl",
        cwd: finishedRun.cwd,
        projectName: "workspace",
        title: "Morning check",
        modifiedAtMs: Date.now(),
      } as unknown as SessionSummary;
      const openSpy = vi.spyOn(useApp.getState(), "openSession").mockResolvedValue();
      const refreshSpy = vi.spyOn(useApp.getState(), "refreshSessions").mockImplementation(async () => {
        useApp.setState({ sessions: [legacySummary] });
      });
      useApp.setState({ tabs: {}, sessions: [], activeTabId: null });

      await openScheduledChat(finishedRun);
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(openSpy).toHaveBeenCalledWith(legacySummary);
    } finally {
      dispose();
    }
  });

  it("waits for initializing plugin runtimes instead of failing early, and records failure when truly unavailable", async () => {
    vi.spyOn(mockBridge, "waitForScheduleMinute").mockImplementation(() => new Promise(() => {}));
    const dispose = installSchedules();
    try {
      const createdAt = new Date(2026, 6, 1, 8, 50).getTime();
      const dueTime = new Date(2026, 6, 1, 9, 0).getTime();
      const pluginId = "plugin.demo-agent" as const;
      const checkingPlugin: PluginInfo = {
        id: pluginId,
        name: "Demo Agent",
        version: "1.0.0",
        apiVersion: "1",
        source: "local",
        root: "/path/to/plugin",
        enabled: true,
        status: "checking",
        message: "",
        capabilities: [],
        settings: [],
        values: {},
      };
      useApp.setState({ pluginsLoaded: false, plugins: [] });
      expect(saveSchedule(makeInput({
        runtime: { harness: pluginId, mode: "default", model: null, effort: null, acpConfig: {} },
        rule: { frequency: "once", at: dueTime },
      }), undefined, createdAt)).toBe(true);

      // While plugins are not loaded yet, runDueMessages skips claiming.
      runDueMessages(dueTime + 1_000);
      expect(useSchedules.getState().plans[0].status).toBe("active");
      expect(useSchedules.getState().plans[0].runs).toHaveLength(0);

      // While the plugin is still probing ("checking"), it continues waiting.
      useApp.setState({ pluginsLoaded: true, plugins: [checkingPlugin] });
      runDueMessages(dueTime + 1_000);
      expect(useSchedules.getState().plans[0].status).toBe("active");
      expect(useSchedules.getState().plans[0].runs).toHaveLength(0);

      // Once probing settles to "missing", it claims and records a clear failure.
      useApp.setState({ plugins: [{ ...checkingPlugin, status: "missing" }] });
      runDueMessages(dueTime + 1_000);
      await waitFor(() => useSchedules.getState().plans[0].runs[0]?.status === "failed");
      expect(useSchedules.getState().plans[0].runs[0].error).toContain("找不到插件");
    } finally {
      dispose();
    }
  });

  it("collapses multiple missed recurring runs into a single launch and advances to the future occurrence", () => {
    expect(loadSchedules()).toBe(true);
    const createdAt = new Date(2026, 6, 1, 8, 0).getTime();
    expect(saveSchedule(makeInput({ rule: { frequency: "daily", time: "09:00" } }), undefined, createdAt)).toBe(true);

    // Pause Guard gate so launch rejects cleanly without spawning mock timers, letting us assert cursor math.
    useApp.setState({
      guard: makeGuard({ gateOpen: false, canLaunch: false, paused: true, gateCode: "manual_paused", reason: "paused" }),
    });

    const threeDaysLater = new Date(2026, 6, 4, 12, 0).getTime();
    runDueMessages(threeDaysLater);
    const afterFirst = useSchedules.getState().plans[0];
    expect(afterFirst.status).toBe("active");
    expect(afterFirst.cursor).toBe(threeDaysLater);
    expect(afterFirst.runs).toHaveLength(1);

    // Calling again immediately does not replay missed days.
    runDueMessages(threeDaysLater + 1_000);
    expect(useSchedules.getState().plans[0].runs).toHaveLength(1);
  });

  it("waits when all process slots are busy and automatically sends once a slot opens", async () => {
    vi.spyOn(mockBridge, "waitForScheduleMinute").mockImplementation(() => new Promise(() => {}));
    const dispose = installSchedules();
    try {
      const busyId = "tab-busy";
      useApp.setState((state) => ({
        settings: { ...state.settings, maxLiveProcesses: 1 },
        tabs: {
          [busyId]: {
            ...state.welcomeTab,
            id: busyId,
            live: true,
            chat: { ...state.welcomeTab.chat, status: "running" },
          },
        },
        activeTabId: busyId,
      }));

      const now = Date.now();
      expect(saveSchedule(makeInput({ rule: { frequency: "once", at: now + 10_000 } }), undefined, now)).toBe(true);
      // Adjust rule.at slightly into the past so the schedule is already due right now.
      useSchedules.setState((s) => ({
        plans: s.plans.map((p) => ({ ...p, cursor: now - 60_000, rule: { frequency: "once", at: now - 1_000 } })),
      }));
      await new Promise((resolve) => setTimeout(resolve, 25));

      // Still waiting while maxLiveProcesses is occupied by an active running tab.
      expect(useSchedules.getState().plans[0].status).toBe("active");
      expect(useSchedules.getState().plans[0].runs).toHaveLength(0);

      // Once the busy tab exits, installSchedules wakes up and launches the waiting schedule.
      const startSpy = vi.spyOn(mockBridge, "startSession").mockResolvedValue();
      const sendSpy = vi.spyOn(mockBridge, "sendUserMessage").mockResolvedValue();
      useApp.setState((state) => ({
        tabs: {
          [busyId]: {
            ...state.tabs[busyId],
            live: false,
            chat: { ...state.tabs[busyId].chat, status: "idle" },
          },
        },
      }));
      await waitFor(() => sendSpy.mock.calls.length === 1);
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(useSchedules.getState().plans[0].status).toBe("completed");
      expect(useSchedules.getState().plans[0].runs).toHaveLength(1);
    } finally {
      dispose();
    }
  });

  it("renders starter examples when empty, grouped plans with history, and excludes Antigravity in editor", () => {
    const renderSchedulesPage = (snapshot: ReturnType<typeof useSchedules.getState>) => {
      const spy = vi.spyOn(scheduleStore, "useSchedules").mockImplementation(((selector?: (state: typeof snapshot) => unknown) =>
        selector ? selector(snapshot) : snapshot) as typeof useSchedules);
      try {
        return renderToStaticMarkup(createElement(SchedulesPage));
      } finally {
        spy.mockRestore();
      }
    };

    const emptyHtml = renderSchedulesPage({ plans: [], ready: true, storageError: false });
    expect(emptyHtml).toContain("从示例开始");
    expect(emptyHtml).toContain("工作日晨报");
    expect(emptyHtml).toContain("每周代码审查");
    expect(emptyHtml).toContain("每月更新日志");

    const activePlan: ScheduledMessage = {
      ...makeInput({ title: "Weekly audit", rule: { frequency: "weekly", weekdays: [1, 3, 5], time: "16:00" } }),
      id: "plan-1",
      status: "active",
      cursor: new Date(2026, 6, 1, 8, 0).getTime(),
      runs: [],
    };
    const listHtml = renderSchedulesPage({ plans: [activePlan], ready: true, storageError: false });
    expect(listHtml).toContain("Weekly audit");
    expect(listHtml).toContain("已开启");
    expect(listHtml).not.toContain("从示例开始");

    // Editor gates unrestricted full-access permission behind explicit confirmation and never defaults to Antigravity.
    const bypassPlan: ScheduledMessage = {
      ...activePlan,
      runtime: { ...activePlan.runtime, mode: "bypass" },
    };
    const spy = vi.spyOn(scheduleStore, "useSchedules").mockImplementation(((selector?: (state: ReturnType<typeof useSchedules.getState>) => unknown) => {
      const snapshot = { plans: [bypassPlan], ready: true, storageError: false };
      return selector ? selector(snapshot) : snapshot;
    }) as typeof useSchedules);
    try {
      const editorHtml = renderToStaticMarkup(createElement(ScheduleEditor, { plan: bypassPlan, close: () => {} }));
      expect(editorHtml).toContain("我允许此消息每次运行时使用完全访问权限");
      expect(editorHtml).not.toContain("Antigravity");
    } finally {
      spy.mockRestore();
    }
  });
});
