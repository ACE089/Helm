import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "./bridge/mock";
import type { AutomationRun, Bridge } from "./bridge/types";
import { createChatState } from "./chat/reducer";
import type { ScheduledMessage } from "./schedule";
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from "./settings";

const mockBridge = createMockBridge("default");
vi.mock("./bridge", () => ({
  bridge: new Proxy({} as Bridge, { get: (_, key) => mockBridge[key as keyof Bridge] }),
}));

import { useApp, type SideChatPanelState, type SideChatThread, type TabState } from "./app-store";
import { useAutomations } from "./automations-store";
import {
  computeSleepPrevention,
  hasActiveScheduledTasks,
  hasRunningTasks,
  installSleepPrevention,
} from "./power-guard";
import { useRouter } from "./router/ledger";
import { useSchedules } from "./scheduled-messages";

const storage = new Map<string, string>();

function makeTab(id: string, patch?: Partial<TabState>): TabState {
  const cwd = "/path/to/workspace";
  return {
    id,
    harness: "claude",
    acpConfig: {},
    cwd,
    projectName: "workspace",
    title: "Session",
    mode: "default",
    model: null,
    effort: null,
    queuedPrompts: [],
    injectedPrompts: [],
    startingPrompt: null,
    live: true,
    lastActiveAt: 1,
    draft: "",
    segments: [],
    attachments: [],
    images: [],
    unread: false,
    lastError: false,
    chat: createChatState({ cwd, harness: "claude" }),
    ...patch,
  };
}

function makeSideThread(id: string, patch?: Partial<SideChatThread>): SideChatThread {
  const cwd = "/path/to/workspace";
  return {
    id,
    title: "Side chat",
    live: true,
    draft: "",
    chat: createChatState({ cwd, harness: "claude" }),
    ...patch,
  };
}

function makePlan(id: string, patch?: Partial<ScheduledMessage>): ScheduledMessage {
  return {
    id,
    title: "Daily summary",
    message: "Summarize recent changes",
    cwd: "/path/to/workspace",
    runtime: { harness: "claude", mode: "default", model: null, effort: null, acpConfig: {} },
    rule: { frequency: "daily", time: "09:00" },
    status: "active",
    cursor: 1_700_000_000_000,
    runs: [],
    ...patch,
  };
}

function makeAutomationRun(runId: string, status: AutomationRun["status"]): AutomationRun {
  return {
    runId,
    automationId: "auto-1",
    status,
    startedAt: 1_700_000_000_000,
    params: {},
  };
}

beforeEach(() => {
  storage.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
    clear: () => storage.clear(),
  });
  useApp.setState({
    settings: { ...DEFAULT_SETTINGS },
    tabs: {},
    sideChats: {},
  });
  useSchedules.setState({ plans: [], ready: true, storageError: false });
  useRouter.setState({ busy: undefined });
  useAutomations.setState({ liveRuns: {} });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("sleep prevention settings", () => {
  it("defaults both sleep-prevention toggles to false and persists explicit booleans", () => {
    expect(loadSettings()).toMatchObject({
      preventSleepWhileRunning: false,
      preventSleepForSchedules: false,
    });

    saveSettings({
      ...DEFAULT_SETTINGS,
      preventSleepWhileRunning: true,
      preventSleepForSchedules: true,
    });
    expect(loadSettings()).toMatchObject({
      preventSleepWhileRunning: true,
      preventSleepForSchedules: true,
    });

    // Corrupt non-boolean values fall back safely to false.
    storage.set(
      "claude-helm.settings",
      JSON.stringify({ preventSleepWhileRunning: "yes", preventSleepForSchedules: 1 }),
    );
    expect(loadSettings()).toMatchObject({
      preventSleepWhileRunning: false,
      preventSleepForSchedules: false,
    });
  });
});

describe("sleep prevention state derivation", () => {
  const emptySnapshot = () => ({
    tabs: {} as Record<string, TabState>,
    sideChats: {} as Record<string, SideChatPanelState>,
    routerBusy: false,
    automationRuns: {} as Record<string, AutomationRun>,
    schedules: { plans: [] as ScheduledMessage[], storageError: false },
  });

  it("detects running main tabs, side chats, background shell tasks, router, automations, and scheduled runs", () => {
    expect(hasRunningTasks(emptySnapshot())).toBe(false);

    // Restoring historical session does not count as running work.
    const restoring = makeTab("t-restore", {
      restoring: true,
      chat: { ...createChatState({ cwd: "/path/to/workspace", harness: "claude" }), status: "starting" },
    });
    expect(hasRunningTasks({ ...emptySnapshot(), tabs: { [restoring.id]: restoring } })).toBe(false);

    // Session paused waiting for user approval does not keep Mac awake forever.
    const pending = makeTab("t-pending", {
      chat: {
        ...createChatState({ cwd: "/path/to/workspace", harness: "claude" }),
        status: "running",
        pending: [{ requestId: "req-1", toolName: "Bash", input: {}, toolUseId: "tu-1" }],
      },
    });
    expect(hasRunningTasks({ ...emptySnapshot(), tabs: { [pending.id]: pending } })).toBe(false);

    // Running main chat tab counts.
    const runningTab = makeTab("t-run", {
      chat: { ...createChatState({ cwd: "/path/to/workspace", harness: "claude" }), status: "running" },
    });
    expect(hasRunningTasks({ ...emptySnapshot(), tabs: { [runningTab.id]: runningTab } })).toBe(true);

    // Sending (waiting/reconnecting) counts.
    const sendingTab = makeTab("t-send", { sending: "waiting" });
    expect(hasRunningTasks({ ...emptySnapshot(), tabs: { [sendingTab.id]: sendingTab } })).toBe(true);

    // Backgrounded shell task counts only while tab is live.
    const bgTask = { id: "bg-1", startedAt: 1, backgrounded: true, command: "npm run build" };
    const liveBgTab = makeTab("t-bg-live", {
      live: true,
      chat: { ...createChatState({ cwd: "/path/to/workspace", harness: "claude" }), shellTasks: [bgTask] },
    });
    const exitedBgTab = makeTab("t-bg-dead", {
      live: false,
      chat: { ...createChatState({ cwd: "/path/to/workspace", harness: "claude" }), shellTasks: [bgTask] },
    });
    expect(hasRunningTasks({ ...emptySnapshot(), tabs: { [liveBgTab.id]: liveBgTab } })).toBe(true);
    expect(hasRunningTasks({ ...emptySnapshot(), tabs: { [exitedBgTab.id]: exitedBgTab } })).toBe(false);

    // Running side chat counts; pending side chat does not.
    const runningSide = makeSideThread("side-1", {
      chat: { ...createChatState({ cwd: "/path/to/workspace", harness: "claude" }), status: "running" },
    });
    expect(
      hasRunningTasks({
        ...emptySnapshot(),
        sideChats: { t1: { open: true, fullscreen: false, activeId: "side-1", threads: [runningSide] } },
      }),
    ).toBe(true);

    // Router busy counts.
    expect(hasRunningTasks({ ...emptySnapshot(), routerBusy: true })).toBe(true);

    // Running automation counts; completed automation does not.
    expect(
      hasRunningTasks({ ...emptySnapshot(), automationRuns: { "auto-1": makeAutomationRun("r1", "running") } }),
    ).toBe(true);
    expect(
      hasRunningTasks({ ...emptySnapshot(), automationRuns: { "auto-1": makeAutomationRun("r1", "succeeded") } }),
    ).toBe(false);

    // Scheduled message run currently running counts.
    const runningSchedule = makePlan("p-run", {
      status: "completed",
      rule: { frequency: "once", at: 1_700_000_000_000 },
      runs: [{ id: "sr-1", at: 1_700_000_000_000, tabId: "tab-1", cwd: "/path/to/workspace", harness: "claude", status: "running" }],
    });
    expect(
      hasRunningTasks({ ...emptySnapshot(), schedules: { plans: [runningSchedule], storageError: false } }),
    ).toBe(true);
  });

  it("detects active schedules and in-flight one-off schedule runs, ignoring paused/completed/storageError", () => {
    expect(hasActiveScheduledTasks({ plans: [], storageError: false })).toBe(false);
    expect(hasActiveScheduledTasks({ plans: [makePlan("p1", { status: "paused" })], storageError: false })).toBe(false);
    expect(hasActiveScheduledTasks({ plans: [makePlan("p1", { status: "completed" })], storageError: false })).toBe(false);
    expect(hasActiveScheduledTasks({ plans: [makePlan("p1", { status: "active" })], storageError: false })).toBe(true);
    expect(hasActiveScheduledTasks({ plans: [makePlan("p1", { status: "active" })], storageError: true })).toBe(false);

    // A one-off schedule whose status already flipped to completed keeps awake until its run settles.
    const runningOnce = makePlan("p-once", {
      status: "completed",
      rule: { frequency: "once", at: 1_700_000_000_000 },
      runs: [{ id: "sr-1", at: 1_700_000_000_000, tabId: "tab-1", cwd: "/path/to/workspace", harness: "claude", status: "running" }],
    });
    expect(hasActiveScheduledTasks({ plans: [runningOnce], storageError: false })).toBe(true);
  });

  it("gates both wake reasons independently by their respective setting toggles", () => {
    const busy = {
      ...emptySnapshot(),
      routerBusy: true,
      schedules: { plans: [makePlan("p1")], storageError: false },
    };
    expect(
      computeSleepPrevention({
        ...busy,
        settings: { preventSleepWhileRunning: false, preventSleepForSchedules: false },
      }),
    ).toEqual({ runningTasks: false, scheduledMessages: false });
    expect(
      computeSleepPrevention({
        ...busy,
        settings: { preventSleepWhileRunning: true, preventSleepForSchedules: false },
      }),
    ).toEqual({ runningTasks: true, scheduledMessages: false });
    expect(
      computeSleepPrevention({
        ...busy,
        settings: { preventSleepWhileRunning: false, preventSleepForSchedules: true },
      }),
    ).toEqual({ runningTasks: false, scheduledMessages: true });
    expect(
      computeSleepPrevention({
        ...busy,
        settings: { preventSleepWhileRunning: true, preventSleepForSchedules: true },
      }),
    ).toEqual({ runningTasks: true, scheduledMessages: true });
  });
});

describe("installSleepPrevention", () => {
  it("syncs store transitions, deduplicates unchanged states, coalesces rapid updates, and releases on dispose", async () => {
    const calls: Array<[boolean, boolean]> = [];
    let releaseFirst!: () => void;
    const spy = vi.spyOn(mockBridge, "setSleepPrevention").mockImplementation((running, scheduled) => {
      calls.push([running, scheduled]);
      if (calls.length === 1) {
        return new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return Promise.resolve();
    });

    const dispose = installSleepPrevention();
    // Initial idle state requires no bridge call.
    expect(calls).toEqual([]);

    // Enabling both toggles without work still makes no bridge call.
    useApp.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        preventSleepWhileRunning: true,
        preventSleepForSchedules: true,
      },
    });
    expect(calls).toEqual([]);

    // Starting an automation acquires runningTasks assertion (first call is pending).
    useAutomations.setState({ liveRuns: { "auto-1": makeAutomationRun("r1", "running") } });
    await Promise.resolve();
    expect(calls).toEqual([[true, false]]);

    // While first IPC is still in-flight, schedule becomes active and automation finishes:
    // coalesced into a single follow-up IPC call once the first resolves.
    useSchedules.setState({ plans: [makePlan("p1", { status: "active" })] });
    useAutomations.setState({ liveRuns: {} });
    expect(calls).toEqual([[true, false]]);

    releaseFirst();
    await vi.waitFor(() => {
      expect(calls).toEqual([
        [true, false],
        [false, true],
      ]);
    });

    // Unrelated updates do not re-invoke bridge.
    useSchedules.setState({ plans: [makePlan("p1", { status: "active", title: "Renamed" })] });
    await Promise.resolve();
    expect(calls).toHaveLength(2);

    // Disposing releases the held assertion cleanly.
    dispose();
    await vi.waitFor(() => {
      expect(calls).toEqual([
        [true, false],
        [false, true],
        [false, false],
      ]);
    });
    expect(spy).toHaveBeenCalledTimes(3);
  });
});
