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
vi.mock("./app-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./app-store")>();
  const useApp = Object.assign(
    <T,>(selector?: (state: ReturnType<typeof actual.useApp.getState>) => T) =>
      selector ? selector(actual.useApp.getState()) : actual.useApp.getState(),
    actual.useApp,
  );
  return { ...actual, useApp };
});

import { resetAppPersistenceForTest, sendScheduledMessage, useApp, type TabState } from "./app-store";
import { createChatState } from "./chat/reducer";
import { registerPlugins } from "./harness";
import {
  draftSessionKey,
  loadWorkspaceState,
  saveMainDraft,
  saveSideChatDraft,
  saveWorkspaceState,
} from "./persistence";
import * as scheduleStore from "./scheduled-messages";
import {
  deleteSchedule,
  installSchedules,
  isScheduleTargetAvailable,
  loadSchedules,
  openScheduledChat,
  openScheduledTarget,
  pauseSchedule,
  resolveScheduleTargetTitle,
  runDueMessages,
  saveSchedule,
  scheduleTargetForTab,
  useSchedules,
} from "./scheduled-messages";
import { useRouter } from "./router/ledger";
import { Composer, canScheduleInComposer } from "./ui/Composer";
import { ScheduleEditor, initialScheduleCwd } from "./ui/ScheduleEditor";
import { readAttachments } from "./schedule-images";
import { scheduleRuntime } from "./ui/ScheduleRuntimePicker";
import { IconArrowRight, IconSideChat } from "./ui/Icons";
import { runLabel, scheduleGroup, SchedulesPage } from "./ui/SchedulesPage";

const STORAGE_KEY = "helm.scheduled-messages.v1";
const storage = new Map<string, string>();
const windowListeners = new Map<string, Set<() => void>>();
const documentListeners = new Map<string, Set<() => void>>();

function mockScheduleImages() {
  const images = new Map<string, string>();
  vi.stubGlobal("indexedDB", {
    open: () => {
      const request = {
        result: {
          close: () => {},
          transaction: () => {
            const tx = {
              objectStore: () => ({
                add: (data: string, key: string) => images.set(key, data),
                delete: (key: string) => images.delete(key),
                get: (key: string) => {
                  const read = { result: images.get(key), onsuccess: () => {} };
                  queueMicrotask(() => read.onsuccess());
                  return read;
                },
              }),
              oncomplete: () => {},
            };
            queueMicrotask(() => tx.oncomplete());
            return tx;
          },
        },
        onsuccess: () => {},
      };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  });
  return images;
}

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
  it("saves, edits, pauses, rejects past one-off resume, and deletes plans", async () => {
    expect(loadSchedules()).toBe(true);
    const now = new Date(2026, 6, 1, 8, 0).getTime();
    const fireAt = new Date(2026, 6, 1, 9, 0).getTime();

    expect(await saveSchedule(makeInput({ rule: { frequency: "once", at: fireAt } }), undefined, now)).toBe(true);
    const created = useSchedules.getState().plans[0];
    expect(created.status).toBe("active");

    expect(pauseSchedule(created.id, true, now + 1_000)).toBe(true);
    expect(useSchedules.getState().plans[0].status).toBe("paused");

    // Trying to resume a one-off plan after its time has passed fails with a warning toast.
    expect(pauseSchedule(created.id, false, fireAt + 60_000)).toBe(false);
    expect(useSchedules.getState().plans[0].status).toBe("paused");
    expect(useApp.getState().toast?.level).toBe("warn");

    // Editing updates the schedule while preserving paused state.
    expect(await saveSchedule(makeInput({ title: "Updated check", rule: { frequency: "daily", time: "10:00" } }), created.id, fireAt + 60_000)).toBe(true);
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
      expect(await saveSchedule(makeInput({ rule: { frequency: "once", at: dueTime } }), undefined, createdAt)).toBe(true);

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

  it("sends a saved Antigravity plan once in a fresh chat, without activating the Router or changing tabs", async () => {
    vi.spyOn(mockBridge, "waitForScheduleMinute").mockImplementation(() => new Promise(() => {}));
    const starts = vi.spyOn(mockBridge, "acpStart");
    const prompts = vi.spyOn(mockBridge, "acpPrompt");
    const dispose = installSchedules();
    try {
      const now = Date.now();
      const at = now + 60_000;
      const input = makeInput({ rule: { frequency: "once", at },
        runtime: { ...makeInput().runtime, harness: "antigravity",
          acpConfig: { model: "gemini-carbon", thought_level: "high", mode: "plan" } } });
      useApp.setState({ tasksOpen: true, guard: makeGuard({ gateOpen: false, canLaunch: false }) });
      expect(await saveSchedule(input, undefined, now)).toBe(true);
      expect(loadSchedules()).toBe(true);
      const saved = useSchedules.getState().plans[0];
      expect(saved.antigravityAutoSend).toBe(true);
      await expect(sendScheduledMessage("unapproved", { ...saved, antigravityAutoSend: undefined })).rejects.toThrow();
      runDueMessages(at - 1);
      expect(starts).not.toHaveBeenCalled();
      runDueMessages(at);
      runDueMessages(at + 1);
      const run = () => useSchedules.getState().plans[0].runs[0];
      await waitFor(() => run()?.status === "completed");
      expect(starts).toHaveBeenCalledExactlyOnceWith({
        tabId: run().tabId, harness: "antigravity", cwd: input.cwd, resumeSessionId: null,
        initialConfig: [
          { configId: "model", value: "gemini-carbon" }, { configId: "thought_level", value: "high" },
          { configId: "mode", value: "plan" },
        ],
      });
      expect(prompts).toHaveBeenCalledExactlyOnceWith(run().tabId, input.message, []);
      expect(useApp.getState()).toMatchObject({ activeTabId: null, tasksOpen: true });
      expect(loadSchedules()).toBe(true);
      runDueMessages(at + 60_000);
      expect(useSchedules.getState().plans[0].runs).toHaveLength(1);
      expect(run().sessionId).toBeTruthy();
      await openScheduledChat(run());
      expect(useApp.getState().activeTabId).toBe(run().tabId);
      await useApp.getState().stopProcess(run().tabId);
      expect(await saveSchedule({ ...input, runtime: makeInput().runtime }, saved.id, now)).toBe(true);
      expect(useSchedules.getState().plans[0].antigravityAutoSend).toBeUndefined();
      expect(loadSchedules()).toBe(true);
      expect(run().harness).toBe("antigravity");
    } finally {
      dispose();
    }
  });

  it("restores pasted image bytes and file references after reload and removes replaced or deleted images", async () => {
    const images = mockScheduleImages();
    vi.spyOn(mockBridge, "waitForScheduleMinute").mockImplementation(() => new Promise(() => {}));
    const prompts = vi.spyOn(mockBridge, "acpPrompt");
    const dispose = installSchedules();
    try {
      const now = Date.now();
      const at = now + 60_000;
      const image = { id: "paste", name: "clipboard.png", index: 1, kind: "image" as const,
        mediaType: "image/png", data: "c2NyZWVuc2hvdA==", previewUrl: "blob:example" };
      const input = makeInput({ rule: { frequency: "once", at }, message: "",
        runtime: { ...makeInput().runtime, harness: "antigravity" }, attachments: [image] });
      const plan = () => useSchedules.getState().plans[0];
      expect(await saveSchedule(input)).toBe(true);
      expect(images.size).toBe(1);
      const old = plan().attachments![0].id;
      expect(storage.get(STORAGE_KEY)).not.toContain(image.data);
      expect(storage.get(STORAGE_KEY)).not.toContain(image.previewUrl);
      const restored = await readAttachments(plan().attachments!);
      expect(restored[0].data).toBe(image.data);
      const file = { id: "doc", kind: "doc" as const, name: "notes.md", index: 1, path: input.cwd + "/notes.md" };
      expect(await saveSchedule({ ...input, message: "Review", attachments: [...restored, file] }, plan().id)).toBe(true);
      await waitFor(() => !images.has(old));
      expect(images.size).toBe(1);
      expect(loadSchedules()).toBe(true);
      runDueMessages(at);
      runDueMessages(at);
      await waitFor(() => plan().runs[0]?.status === "completed");
      expect(prompts).toHaveBeenCalledExactlyOnceWith(plan().runs[0].tabId, "@notes.md\n\nReview", [
        expect.objectContaining({ mediaType: image.mediaType, data: image.data }),
      ]);
      await useApp.getState().stopProcess(plan().runs[0].tabId);
      expect(deleteSchedule(plan().id)).toBe(true);
      await waitFor(() => images.size === 0);
    } finally {
      dispose();
      vi.stubGlobal("indexedDB", undefined);
    }
  });

  it("delivers a clipboard screenshot without requiring a path or additional text", async () => {
    mockScheduleImages();
    vi.spyOn(mockBridge, "waitForScheduleMinute").mockImplementation(() => new Promise(() => {}));
    const prompts = vi.spyOn(mockBridge, "acpPrompt");
    const dispose = installSchedules();
    try {
      const at = Date.now() + 60_000;
      const image = { id: "paste", name: "clipboard.png", index: 1, kind: "image" as const,
        mediaType: "image/png", data: "c2NyZWVuc2hvdA==" };
      const input = makeInput({ rule: { frequency: "once", at }, message: "", attachments: [image],
        runtime: { ...makeInput().runtime, harness: "antigravity" } });
      expect(await saveSchedule(input)).toBe(true);
      expect(loadSchedules()).toBe(true);
      runDueMessages(at);
      const run = () => useSchedules.getState().plans[0].runs[0];
      await waitFor(() => run()?.status === "completed");
      expect(prompts).toHaveBeenCalledExactlyOnceWith(run().tabId, "", [
        expect.objectContaining({ mediaType: image.mediaType, data: image.data }),
      ]);
      await useApp.getState().stopProcess(run().tabId);
    } finally {
      dispose();
      vi.stubGlobal("indexedDB", undefined);
    }
  });

  it("marks an unavailable file reference failed without sending the rest of the message", async () => {
    const inspect = vi.spyOn(mockBridge, "inspectFile").mockRejectedValueOnce(new Error("missing"));
    const start = vi.spyOn(mockBridge, "acpStart");
    const at = Date.now() + 60_000;
    const file = { id: "doc", kind: "doc" as const, name: "notes.md", index: 1, path: "/example/notes.md" };
    expect(loadSchedules()).toBe(true);
    expect(await saveSchedule(makeInput({ rule: { frequency: "once", at },
      runtime: { ...makeInput().runtime, harness: "codex" }, attachments: [file] }))).toBe(true);
    runDueMessages(at);
    runDueMessages(at);
    const plan = () => useSchedules.getState().plans[0];
    await waitFor(() => plan().runs[0]?.status === "failed");
    expect(inspect).toHaveBeenCalledExactlyOnceWith(file.path);
    expect(plan().runs[0].error).toContain(file.name);
    expect(plan().runs[0].issue).toBe("attachment");
    expect(runLabel(plan().runs[0])).toBe("附件不可用");
    expect(start).not.toHaveBeenCalled();
  });

  it("does not send partial messages when images disappear or a plan is paused while loading", async () => {
    const images = mockScheduleImages();
    const start = vi.spyOn(mockBridge, "acpStart");
    const at = Date.now() + 60_000;
    const input = makeInput({ rule: { frequency: "once", at },
      runtime: { ...makeInput().runtime, harness: "antigravity" },
      attachments: [
        { id: "img", name: "paste.png", kind: "image", index: 1, mediaType: "image/png", data: "YWJj" },
        { id: "img2", name: "second.png", kind: "image", index: 2, mediaType: "image/png", data: "ZGVm" },
      ] });
    try {
      expect(loadSchedules()).toBe(true);
      expect(await saveSchedule(input)).toBe(true);
      const plan = () => useSchedules.getState().plans[0];
      runDueMessages(at);
      pauseSchedule(plan().id, true);
      await readAttachments(plan().attachments!);
      expect(plan().runs).toHaveLength(0);
      images.delete(plan().attachments![0].id);
      const restored = await readAttachments(plan().attachments!);
      expect(restored.map(item => item.data)).toEqual([undefined, "ZGVm"]);
      expect(await saveSchedule({ ...input, attachments: restored }, plan().id)).toBe(false);
      pauseSchedule(plan().id, false);
      runDueMessages(at);
      await waitFor(() => plan().runs[0]?.status === "failed");
      expect(plan().runs[0].error).toContain("图片");
      expect(start).not.toHaveBeenCalled();
    } finally {
      vi.stubGlobal("indexedDB", undefined);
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
      expect(await saveSchedule(makeInput({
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

  it("collapses multiple missed recurring runs into a single launch and advances to the future occurrence", async () => {
    expect(loadSchedules()).toBe(true);
    const createdAt = new Date(2026, 6, 1, 8, 0).getTime();
    expect(await saveSchedule(makeInput({ rule: { frequency: "daily", time: "09:00" } }), undefined, createdAt)).toBe(true);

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
      expect(await saveSchedule(makeInput({ rule: { frequency: "once", at: now + 10_000 } }), undefined, now)).toBe(true);
      // Adjust rule.at slightly into the past so the schedule is already due right now.
      useSchedules.setState((s) => ({
        plans: s.plans.map((p) => ({ ...p, cursor: now - 60_000, rule: { frequency: "once", at: now - 1_000 } })),
      }));
      await new Promise((resolve) => setTimeout(resolve, 25));

      // Still waiting while maxLiveProcesses is occupied by an active running tab.
      expect(useSchedules.getState().plans[0].status).toBe("active");
      expect(useSchedules.getState().plans[0].runs).toHaveLength(0);

      const plans = useSchedules.getState().plans;
      expect(scheduleStore.scheduleWaitReason(plans[0], plans)).toBe("slot");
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
      expect(scheduleGroup(useSchedules.getState().plans[0])).toBe("running");
      expect(useSchedules.getState().plans[0].status).toBe("completed");
      expect(useSchedules.getState().plans[0].runs).toHaveLength(1);
      expect(scheduleGroup({
        ...useSchedules.getState().plans[0],
        status: "active",
      })).toBe("running");
      expect(scheduleGroup({
        ...useSchedules.getState().plans[0],
        status: "active",
        runs: [{ ...useSchedules.getState().plans[0].runs[0], status: "completed" }],
      })).toBe("active");
    } finally {
      dispose();
    }
  });

  it("renders starter examples, grouped plans, and Antigravity settings including the live Turbo confirmation", () => {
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

    // The editor requires a separate confirmation for unrestricted tool access.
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
      const tab = useApp.getState().welcomeTab;
      const source = {
        ...tab, harness: "antigravity" as const, live: true, acpSkipPermissions: true, cwd: activePlan.cwd,
        acpConfig: { mode: "plan", model: "gemini-neon" },
        chat: { ...tab.chat, acp: { commands: [], supportsImages: true, configOptions: [
          { id: "mode", name: "Mode", currentValue: "default", options: [{ value: "default", name: "Default" }] },
          { id: "model", name: "Model", currentValue: "gemini-carbon", options: [{ value: "gemini-carbon", name: "Carbon" }] },
        ] } },
      };
      expect(scheduleRuntime("antigravity", source.cwd, source).acpConfig).toMatchObject({ mode: "bypass", model: "gemini-carbon" });
      const agyHtml = renderToStaticMarkup(createElement(ScheduleEditor, { source, close: () => {} }));
      expect(agyHtml).toContain("Antigravity");
      expect(agyHtml).toContain("全放行");
      expect(agyHtml).toContain("我允许此消息每次运行时使用完全访问权限");
      expect(agyHtml).toContain("自动发送到新的 Antigravity 会话");
      expect(agyHtml).toContain("data-popover-bounds");
      expect(agyHtml).toContain('id="schedule-workspace"');

      // Opening from a Router workspace skips the internal router path and picks a real project.
      const prevRouterPrefs = useRouter.getState().prefs;
      useRouter.setState({ prefs: { ...prevRouterPrefs, roots: ["/Users/demo/.helm-router"] } });
      try {
        expect(initialScheduleCwd([undefined, undefined, "/Users/demo/.helm-router/workspace", "/Users/demo/app"])).toBe("/Users/demo/app");
        expect(initialScheduleCwd(["/Users/demo/.helm-router/workspace"])).toBe("");
      } finally {
        useRouter.setState({ prefs: prevRouterPrefs });
      }
    } finally {
      spy.mockRestore();
    }
  });
});

describe("session-targeted scheduled messages (Composer current chat)", () => {
  function makeChatTab(overrides: Partial<TabState> = {}): TabState {
    const base = useApp.getState().welcomeTab;
    const cwd = overrides.cwd ?? "/path/to/workspace";
    const harness = overrides.harness ?? "antigravity";
    return {
      ...base,
      id: "tab-existing",
      cwd,
      projectName: "workspace",
      harness,
      title: "Fix login bug",
      live: false,
      draft: "",
      segments: [],
      attachments: [],
      images: [],
      queuedPrompts: [],
      injectedPrompts: [],
      chat: createChatState({ cwd, harness }),
      ...overrides,
    };
  }

  it("blocks a scheduled chat after its permission changes, before starting the process", async () => {
    vi.spyOn(mockBridge, "waitForScheduleMinute").mockImplementation(() => new Promise(() => {}));
    const dispose = installSchedules();
    try {
      const tab = makeChatTab({
        harness: "claude", mode: "default",
        chat: createChatState({ cwd: "/path/to/workspace", harness: "claude", sessionId: "existing" }),
      });
      useApp.setState({ activeTabId: tab.id, tabs: { [tab.id]: tab } });
      const now = Date.now();
      const at = now + 120_000;
      const input = makeInput({ target: scheduleTargetForTab(tab), rule: { frequency: "once", at } });
      expect(await saveSchedule(input, undefined, now)).toBe(true);
      const starts = vi.spyOn(mockBridge, "startSession");
      const prompts = vi.spyOn(mockBridge, "sendUserMessage").mockResolvedValue(undefined);
      await useApp.getState().setMode("bypass");
      runDueMessages(at);
      const run = () => useSchedules.getState().plans[0].runs[0];
      await waitFor(() => run()?.status === "failed");
      expect(run().error).toContain("权限已变化");
      expect(starts).not.toHaveBeenCalled();
      expect(prompts).not.toHaveBeenCalled();
      expect(useApp.getState().tabs[tab.id].queuedPrompts).toEqual([]);
    } finally {
      dispose();
    }
  });

  it("rechecks the live mode after asynchronous launch and before writing", async () => {
    vi.spyOn(mockBridge, "waitForScheduleMinute").mockImplementation(() => new Promise(() => {}));
    const dispose = installSchedules();
    try {
      const now = Date.now();
      const at = now + 120_000;
      expect(await saveSchedule(makeInput({ rule: { frequency: "once", at } }), undefined, now)).toBe(true);
      vi.spyOn(mockBridge, "startSession").mockImplementation(async ({ tabId }) => {
        useApp.setState(({ tabs }) => ({ tabs: { ...tabs, [tabId]: { ...tabs[tabId], mode: "bypass" } } }));
      });
      const prompts = vi.spyOn(mockBridge, "sendUserMessage").mockResolvedValue(undefined);
      runDueMessages(at);
      const run = () => useSchedules.getState().plans[0].runs[0];
      await waitFor(() => run()?.status === "failed");
      expect(run().error).toContain("权限已变化");
      expect(prompts).not.toHaveBeenCalled();
      expect(useApp.getState().tabs[run().tabId].queuedPrompts).toEqual([]);
    } finally {
      dispose();
    }
  });

  it.each(["startSession", "sendUserMessage"] as const)(
    "does not transfer failed scheduled deliveries to the ordinary queue after %s fails", async (method) => {
      vi.spyOn(mockBridge, "waitForScheduleMinute").mockImplementation(() => new Promise(() => {}));
      const dispose = installSchedules();
      try {
        const now = Date.now();
        const at = now + 120_000;
        expect(await saveSchedule(makeInput({ rule: { frequency: "once", at } }), undefined, now)).toBe(true);
        const attempt = vi.spyOn(mockBridge, method).mockRejectedValueOnce({ code: "io", message: "delivery unknown" });
        runDueMessages(at);
        const run = () => useSchedules.getState().plans[0].runs[0];
        await waitFor(() => run()?.status === "failed");
        expect(attempt).toHaveBeenCalledTimes(1);
        expect(run().issue).toBe(method === "sendUserMessage" ? "uncertain" : undefined);
        expect(runLabel(run())).toBe(method === "sendUserMessage" ? "发送结果未确认" : "失败");
        expect(scheduleGroup(useSchedules.getState().plans[0])).toBe("completed");
        const tab = useApp.getState().tabs[run().tabId];
        expect(tab.queuedPrompts).toEqual([]);
        expect(tab.chat.items.some((item) => item.kind === "user")).toBe(false);
      } finally {
        dispose();
      }
    },
  );

  it("saves without sending immediately, delivers into the original live chat continuing context, preserves drafts and active workspace, and jumps back to it", async () => {
    vi.spyOn(mockBridge, "waitForScheduleMinute").mockImplementation(() => new Promise(() => {}));
    const starts = vi.spyOn(mockBridge, "acpStart");
    const prompts = vi.spyOn(mockBridge, "acpPrompt");
    const dispose = installSchedules();
    try {
      const existingId = "tab-live-agy";
      const otherId = "tab-other-workspace";
      const cwd = "/path/to/workspace";

      // Start a real live Antigravity conversation with one prior completed turn.
      await mockBridge.acpStart({
        tabId: existingId,
        harness: "antigravity",
        cwd,
        resumeSessionId: "agy-existing-1",
        initialConfig: [],
      });
      const existingTab = makeChatTab({
        id: existingId,
        cwd,
        harness: "antigravity",
        title: "Refactor auth",
        live: true,
        draft: "Unsent draft inside target chat",
        task: { started: Date.now() - 10_000, finished: Date.now() - 5_000 },
        chat: {
          ...createChatState({ cwd, harness: "antigravity", sessionId: "agy-existing-1" }),
          items: [
            { kind: "user", id: "u1", text: "First turn", images: [], timestamp: 1 },
            { kind: "assistant", id: "a1", messageId: "m1", streamed: false, blocks: [{ kind: "text", text: "First reply" }] },
          ],
        },
      });
      const otherTab = makeChatTab({
        id: otherId,
        cwd: "/path/to/another-project",
        projectName: "another-project",
        harness: "claude",
        title: "Other work",
        draft: "Foreground draft in another workspace",
      });
      useApp.setState({
        tabs: { [existingId]: existingTab, [otherId]: otherTab },
        activeTabId: otherId,
      });

      starts.mockClear();
      prompts.mockClear();

      const now = Date.now();
      const dueAtMs = now + 120_000;
      const target = scheduleTargetForTab(existingTab);
      expect(target).toEqual({
        kind: "session",
        tabId: existingId,
        sessionId: "agy-existing-1",
        title: "Refactor auth",
      });

      const saved = await saveSchedule(
        makeInput({
          title: "Follow up auth tests",
          message: "Run the auth regression suite now.",
          cwd,
          runtime: { harness: "antigravity", mode: "default", model: null, effort: null, acpConfig: {} },
          rule: { frequency: "once", at: dueAtMs },
          target,
        }),
        undefined,
        now,
      );
      expect(saved).toBe(true);

      // Saving must NOT send immediately or create any new tab.
      expect(starts).not.toHaveBeenCalled();
      expect(prompts).not.toHaveBeenCalled();
      expect(Object.keys(useApp.getState().tabs).sort()).toEqual([existingId, otherId].sort());

      // Firing when due sends directly into the original live chat, without starting a new session.
      runDueMessages(dueAtMs);
      const run = () => useSchedules.getState().plans[0].runs[0];
      expect(run()?.status).toBe("running");
      expect(run()?.tabId).toBe(existingId);

      await waitFor(() => run()?.status === "completed");
      expect(starts).not.toHaveBeenCalled();
      expect(prompts).toHaveBeenCalledExactlyOnceWith(existingId, "Run the auth regression suite now.", []);
      expect(Object.keys(useApp.getState().tabs).sort()).toEqual([existingId, otherId].sort());

      // Prior context is preserved and new turn is appended in the same chat.
      const updatedTarget = useApp.getState().tabs[existingId];
      expect(updatedTarget.chat.items.some((item) => item.kind === "user" && item.text === "First turn")).toBe(true);
      expect(updatedTarget.chat.items.some((item) => item.kind === "user" && item.text === "Run the auth regression suite now.")).toBe(true);
      // Both target draft and foreground workspace/tab remain completely untouched.
      expect(updatedTarget.draft).toBe("Unsent draft inside target chat");
      expect(useApp.getState().activeTabId).toBe(otherId);
      expect(useApp.getState().tabs[otherId].draft).toBe("Foreground draft in another workspace");
      expect(run().sessionId).toBe("agy-existing-1");

      // History jump navigates back to the original chat.
      await openScheduledChat(run());
      expect(useApp.getState().activeTabId).toBe(existingId);

      await useApp.getState().stopProcess(existingId);
    } finally {
      dispose();
    }
  });

  it("waits while the target session is busy (running, pending approval, or queued) and fires once idle even at maxLiveProcesses=1", async () => {
    vi.spyOn(mockBridge, "waitForScheduleMinute").mockImplementation(() => new Promise(() => {}));
    const prompts = vi.spyOn(mockBridge, "acpPrompt");
    const dispose = installSchedules();
    try {
      const tabId = "tab-busy-session";
      const cwd = "/path/to/workspace";
      await mockBridge.acpStart({
        tabId,
        harness: "antigravity",
        cwd,
        resumeSessionId: "agy-busy-1",
        initialConfig: [],
      });
      const busyTab = makeChatTab({
        id: tabId,
        cwd,
        harness: "antigravity",
        live: true,
        chat: {
          ...createChatState({ cwd, harness: "antigravity", sessionId: "agy-busy-1" }),
          status: "running",
        },
      });
      useApp.setState((s) => ({
        settings: { ...s.settings, maxLiveProcesses: 1 },
        tabs: { [tabId]: busyTab },
        activeTabId: tabId,
      }));

      const now = Date.now();
      expect(
        await saveSchedule(
          makeInput({
            cwd,
            message: "Continue after current turn",
            runtime: { harness: "antigravity", mode: "default", model: null, effort: null, acpConfig: {} },
            rule: { frequency: "once", at: now + 60_000 },
            target: scheduleTargetForTab(busyTab),
          }),
          undefined,
          now,
        ),
      ).toBe(true);
      // Make plan immediately due.
      useSchedules.setState((s) => ({
        plans: s.plans.map((p) => ({ ...p, cursor: now - 60_000, rule: { frequency: "once", at: now - 1_000 } })),
      }));
      await new Promise((r) => setTimeout(r, 30));

      const reason = () => {
        const { plans } = useSchedules.getState();
        return scheduleStore.scheduleWaitReason(plans[0], plans);
      };
      expect(reason()).toBe("reply");
      // Still waiting while running.
      expect(useSchedules.getState().plans[0].runs).toHaveLength(0);
      expect(prompts).not.toHaveBeenCalled();

      // Transition to idle with a pending permission prompt — must still wait.
      useApp.setState((s) => ({
        tabs: {
          [tabId]: {
            ...s.tabs[tabId],
            chat: {
              ...s.tabs[tabId].chat,
              status: "idle",
              pending: [{ kind: "permission", requestId: "req-1", toolName: "Bash", input: {}, toolUseId: "tu-1", description: null }],
            },
          },
        },
      }));
      await new Promise((r) => setTimeout(r, 30));
      expect(useSchedules.getState().plans[0].runs).toHaveLength(0);

      expect(reason()).toBe("permission");
      // Clear pending but leave a queued prompt — must still wait.
      useApp.setState((s) => ({
        tabs: {
          [tabId]: {
            ...s.tabs[tabId],
            queuedPrompts: ["User queued follow-up"],
            chat: { ...s.tabs[tabId].chat, pending: [] },
          },
        },
      }));
      await new Promise((r) => setTimeout(r, 30));
      expect(useSchedules.getState().plans[0].runs).toHaveLength(0);

      expect(reason()).toBe("queue");
      useApp.setState(s => ({ tabs: { [tabId]: { ...s.tabs[tabId], restoring: true } } }));
      expect(reason()).toBe("history");
      useApp.setState(s => ({ tabs: { [tabId]: { ...s.tabs[tabId], restoring: false } } }));
      // Once queue drains and tab is idle, schedule wakes up and delivers on the already-live tab even with maxLiveProcesses=1.
      useApp.setState((s) => ({
        tabs: { [tabId]: { ...s.tabs[tabId], queuedPrompts: [] } },
      }));
      await waitFor(() => useSchedules.getState().plans[0].runs[0]?.status === "completed");
      expect(prompts).toHaveBeenCalledExactlyOnceWith(tabId, "Continue after current turn", []);
      expect(Object.keys(useApp.getState().tabs)).toEqual([tabId]);
      await useApp.getState().stopProcess(tabId);
    } finally {
      dispose();
    }
  });

  it("disallows scheduling in newly opened blank chats without sessionId, and tracks reopened tabs and Claude rewinds for established chats", async () => {
    vi.spyOn(mockBridge, "waitForScheduleMinute").mockImplementation(() => new Promise(() => {}));
    const dispose = installSchedules();
    try {
      const tabId = "tab-fresh-before-id";
      const cwd = "/path/to/workspace";
      const freshTab = makeChatTab({
        id: tabId,
        cwd,
        harness: "claude",
        title: null,
        live: false,
        chat: createChatState({ cwd, harness: "claude" }),
      });
      useApp.setState({ tabs: { [tabId]: freshTab }, activeTabId: tabId });

      // Neither welcome screen nor a newly opened blank chat exposes Composer scheduling.
      expect(canScheduleInComposer(useApp.getState().welcomeTab)).toBe(false);
      expect(canScheduleInComposer(freshTab)).toBe(false);
      expect(scheduleTargetForTab(useApp.getState().welcomeTab)).toBeUndefined();
      expect(scheduleTargetForTab(freshTab)).toBeUndefined();

      const now = Date.now();
      const dueAtMs = now + 60_000;
      expect(
        await saveSchedule(
          makeInput({
            cwd,
            message: "Should reject target without sessionId",
            runtime: { harness: "claude", mode: "default", model: null, effort: null, acpConfig: {} },
            rule: { frequency: "once", at: dueAtMs },
            target: { kind: "session", tabId } as unknown as ScheduleInput["target"],
          }),
          undefined,
          now,
        ),
      ).toBe(false);
      expect(useSchedules.getState().plans).toHaveLength(0);

      // Once the session is established with a persisted sessionId, Composer scheduling is enabled.
      const establishedTab = makeChatTab({
        id: tabId,
        cwd,
        harness: "claude",
        title: "Deployment check",
        live: true,
        chat: createChatState({ cwd, harness: "claude", sessionId: "claude-sess-1" }),
      });
      useApp.setState({ tabs: { [tabId]: establishedTab }, activeTabId: tabId });
      expect(canScheduleInComposer(establishedTab)).toBe(true);
      expect(
        await saveSchedule(
          makeInput({
            cwd,
            message: "Check deployment after first turn",
            runtime: { harness: "claude", mode: "default", model: null, effort: null, acpConfig: {} },
            rule: { frequency: "once", at: dueAtMs },
            target: scheduleTargetForTab(establishedTab),
          }),
          undefined,
          now,
        ),
      ).toBe(true);
      expect(useSchedules.getState().plans[0].target).toEqual({
        kind: "session",
        tabId,
        sessionId: "claude-sess-1",
        title: "Deployment check",
      });

      // Rewinding to an earlier turn updates target.sessionId to the new persisted sessionId.
      useApp.setState((s) => ({
        tabs: {
          ...s.tabs,
          [tabId]: {
            ...s.tabs[tabId],
            chat: { ...s.tabs[tabId].chat, sessionId: "claude-sess-rewound" },
          },
        },
      }));
      expect(useSchedules.getState().plans[0].target?.sessionId).toBe("claude-sess-rewound");

      // Reopening under a new tabId updates target.tabId.
      const reopenedId = "tab-reopened-claude";
      useApp.setState({
        tabs: {
          [reopenedId]: makeChatTab({
            id: reopenedId,
            cwd,
            harness: "claude",
            title: "Deployment check",
            live: false,
            chat: createChatState({ cwd, harness: "claude", sessionId: "claude-sess-rewound" }),
          }),
        },
      });
      expect(useSchedules.getState().plans[0].target?.tabId).toBe(reopenedId);

      // Rewinding all turns back to empty keeps the stored plan valid (retaining sessionId)
      // and marks the target unavailable instead of binding to the empty tab.
      useApp.setState((s) => ({
        tabs: {
          [reopenedId]: {
            ...s.tabs[reopenedId],
            chat: { ...s.tabs[reopenedId].chat, sessionId: undefined, items: [] },
          },
        },
        sessions: [],
        sessionsLoaded: { ...s.sessionsLoaded, claude: true },
      }));
      expect(loadSchedules()).toBe(true);
      expect(useSchedules.getState().plans[0].target?.sessionId).toBe("claude-sess-rewound");
      expect(isScheduleTargetAvailable(useSchedules.getState().plans[0])).toBe(false);
    } finally {
      dispose();
    }
  });

  it("resumes a closed Claude session after reload without disturbing foreground tab and waits for ACP session discovery", async () => {
    vi.spyOn(mockBridge, "waitForScheduleMinute").mockImplementation(() => new Promise(() => {}));
    const startSessionSpy = vi.spyOn(mockBridge, "startSession");
    const loadSessionSpy = vi.spyOn(mockBridge, "loadSession");
    const acpStartSpy = vi.spyOn(mockBridge, "acpStart");
    const dispose = installSchedules();
    try {
      const now = Date.now();
      const dueAtMs = now + 60_000;
      const listed = await mockBridge.listSessions();
      const mockA = listed.find((s) => s.id === "mock-a")!;
      const claudeSummary: SessionSummary = { ...mockA, harness: "claude" };
      const claudeSessionKey = draftSessionKey("claude", claudeSummary.id);
      resetAppPersistenceForTest();
      saveMainDraft(claudeSessionKey, {
        draft: "Saved draft before closing",
        segments: [{ type: "text", text: "Saved draft before closing" }],
        attachments: [],
      });
      saveSideChatDraft(claudeSessionKey, "side-1", {
        draft: "Saved side question",
        quotes: [],
      });
      saveWorkspaceState({
        ...loadWorkspaceState({ now }),
        sessions: {
          [claudeSessionKey]: {
            rightPanelOpen: true,
            rightPanelWidth: 620,
            activeWorkbenchTabKey: "files:src/retry.ts",
            fileTabs: [{ path: "src/retry.ts" }],
            updatedAtMs: now,
          },
        },
        updatedAtMs: now,
      }, { now });
      const fgTab = makeChatTab({ id: "tab-fg", cwd: "/path/to/other", harness: "claude", draft: "Keep me" });
      useApp.setState((s) => ({
        tabs: { "tab-fg": fgTab },
        activeTabId: "tab-fg",
        rightPanels: {},
        sideChats: {},
        workspace: { ...s.workspace, rightPanelWidth: 420 },
        sessions: [claudeSummary],
        sessionsLoaded: { ...s.sessionsLoaded, claude: true, antigravity: false },
      }));

      // 1. Closed Claude session plan restores history & resumes mock-a in the background.
      expect(
        await saveSchedule(
          makeInput({
            title: "Continue retry tuning",
            message: "Summarize the final backoff parameters.",
            cwd: claudeSummary.cwd,
            runtime: { harness: "claude", mode: "default", model: null, effort: null, acpConfig: {} },
            rule: { frequency: "once", at: dueAtMs },
            target: { kind: "session", tabId: "tab-closed-claude", sessionId: claudeSummary.id, title: claudeSummary.title },
          }),
          undefined,
          now,
        ),
      ).toBe(true);

      // 2. Closed Antigravity session while discovery is still in flight (sessionsLoaded.antigravity = false).
      expect(
        await saveSchedule(
          makeInput({
            title: "Wait for discovery",
            message: "Resume after startup list loads.",
            cwd: "/path/to/workspace",
            runtime: { harness: "antigravity", mode: "default", model: null, effort: null, acpConfig: {} },
            rule: { frequency: "once", at: dueAtMs },
            target: { kind: "session", tabId: "tab-closed-agy", sessionId: "agy-discovered-later", title: "Discovered chat" },
          }),
          undefined,
          now,
        ),
      ).toBe(true);

      runDueMessages(dueAtMs);

      const claudePlan = () => useSchedules.getState().plans.find((p) => p.title === "Continue retry tuning")!;
      const agyPlan = () => useSchedules.getState().plans.find((p) => p.title === "Wait for discovery")!;

      // Antigravity plan stays waiting while sessionsLoaded.antigravity is false (does not falsely fail!).
      expect(agyPlan().runs).toHaveLength(0);
      expect(acpStartSpy).not.toHaveBeenCalled();

      // Claude plan loads mock-a history and resumes mock-a.
      const claudeTabId = claudePlan().runs[0].tabId;
      await waitFor(() => (useApp.getState().tabs[claudeTabId]?.chat.pending.length ?? 0) > 0);
      const pending = useApp.getState().tabs[claudeTabId].chat.pending[0];
      await useApp.getState().respond(pending.requestId, { behavior: "allow" }, false, claudeTabId);
      await waitFor(() => claudePlan().runs[0]?.status === "completed");

      expect(loadSessionSpy).toHaveBeenCalledWith(claudeSummary.path);
      expect(startSessionSpy).toHaveBeenCalledWith(expect.objectContaining({ resumeSessionId: "mock-a" }));
      expect(claudePlan().runs[0].sessionId).toBe("mock-a");
      expect(useApp.getState().tabs[claudeTabId].chat.items.some((i) => i.kind === "user" && i.text === "优化轮询的重试间隔")).toBe(true);
      expect(useApp.getState().tabs[claudeTabId].draft).toBe("Saved draft before closing");
      expect(useApp.getState().sideChats[claudeTabId]?.threads[0]?.draft).toBe("Saved side question");
      expect(useApp.getState().rightPanels[claudeTabId]?.tabs.some((rt) => rt.kind === "files" && rt.fileTabs?.some((f) => f.path === "src/retry.ts"))).toBe(true);
      expect(useApp.getState().activeTabId).toBe("tab-fg");
      expect(useApp.getState().tabs["tab-fg"].draft).toBe("Keep me");
      expect(useApp.getState().workspace.rightPanelWidth).toBe(420);

      // Now ACP discovery finishes and exposes agy-discovered-later -> waiting plan fires and resumes it.
      useApp.setState((s) => ({
        sessions: [
          ...s.sessions,
          {
            id: "agy-discovered-later",
            path: "",
            cwd: "/path/to/workspace",
            projectName: "workspace",
            title: "Discovered chat",
            modifiedAtMs: now,
            harness: "antigravity",
          },
        ],
        sessionsLoaded: { ...s.sessionsLoaded, antigravity: true },
      }));
      // Ensure the due time is <= Date.now() for the live wakeup check.
      useSchedules.setState((s) => ({
        plans: s.plans.map((p) =>
          p.title === "Wait for discovery" ? { ...p, cursor: now - 60_000, rule: { frequency: "once", at: now - 1_000 } } : p,
        ),
      }));
      await waitFor(() => agyPlan().runs[0]?.status === "completed");
      expect(acpStartSpy).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ resumeSessionId: "agy-discovered-later" }));

      await useApp.getState().stopProcess(claudeTabId);
      await useApp.getState().stopProcess(agyPlan().runs[0].tabId);
    } finally {
      dispose();
    }
  });

  it("fails explicitly and never silently falls back to a new chat when target is closed without sessionId, deleted, or lacks session.resume", async () => {
    vi.spyOn(mockBridge, "waitForScheduleMinute").mockImplementation(() => new Promise(() => {}));
    const acpStartSpy = vi.spyOn(mockBridge, "acpStart");
    const startSessionSpy = vi.spyOn(mockBridge, "startSession");
    const refreshSpy = vi.spyOn(useApp.getState(), "refreshSessions").mockResolvedValue();
    const dispose = installSchedules();
    const noResumePlugin: PluginInfo = {
      id: "plugin.no-resume",
      name: "OneShot Plugin",
      version: "1.0.0",
      apiVersion: "1",
      source: "local",
      root: "/path/to/plugin",
      enabled: true,
      status: "ready",
      message: "",
      capabilities: ["chat.files"],
      settings: [],
      values: {},
    };
    registerPlugins([noResumePlugin]);
    try {
      const now = Date.now();
      const dueAtMs = now + 60_000;
      useApp.setState((s) => ({
        tabs: {
          "tab-no-resume": makeChatTab({
            id: "tab-no-resume",
            cwd: "/path/to/workspace",
            harness: "plugin.no-resume",
            live: false,
            chat: createChatState({ cwd: "/path/to/workspace", harness: "plugin.no-resume", sessionId: "plugin.no-resume:s1" }),
          }),
        },
        sessions: [],
        sessionsLoaded: { ...s.sessionsLoaded, claude: true, antigravity: true },
        plugins: [noResumePlugin],
        pluginsLoaded: true,
      }));

      // 1. Target without sessionId is explicitly rejected at save time.
      expect(
        await saveSchedule(
          makeInput({
            title: "Missing unsaved tab",
            runtime: { harness: "antigravity", mode: "default", model: null, effort: null, acpConfig: {} },
            rule: { frequency: "once", at: dueAtMs },
            target: { kind: "session", tabId: "tab-vanished", title: "Vanished" } as unknown as ScheduleInput["target"],
          }),
          undefined,
          now,
        ),
      ).toBe(false);

      // 2. Deleted session with sessionId.
      expect(
        await saveSchedule(
          makeInput({
            title: "Deleted session",
            runtime: { harness: "claude", mode: "default", model: null, effort: null, acpConfig: {} },
            rule: { frequency: "once", at: dueAtMs + 1_000 },
            target: { kind: "session", tabId: "tab-deleted", sessionId: "sess-deleted", title: "Deleted" },
          }),
          undefined,
          now,
        ),
      ).toBe(true);

      // 3. Stopped plugin tab lacking session.resume capability.
      expect(
        await saveSchedule(
          makeInput({
            title: "Non-resumable plugin",
            runtime: { harness: "plugin.no-resume", mode: "default", model: null, effort: null, acpConfig: {} },
            rule: { frequency: "once", at: dueAtMs + 2_000 },
            target: { kind: "session", tabId: "tab-no-resume", sessionId: "plugin.no-resume:s1", title: "Plugin chat" },
          }),
          undefined,
          now,
        ),
      ).toBe(true);

      runDueMessages(dueAtMs + 5_000);
      await waitFor(() =>
        useSchedules.getState().plans.every((p) => p.runs[0]?.status === "failed"),
      );

      const byTitle = (t: string) => useSchedules.getState().plans.find((p) => p.title === t)!;
      expect(byTitle("Deleted session").runs[0].error).toContain("找不到原会话");
      expect(byTitle("Non-resumable plugin").runs[0].error).toContain("不支持恢复会话");
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(acpStartSpy).not.toHaveBeenCalled();
      expect(startSessionSpy).not.toHaveBeenCalled();
      expect(Object.keys(useApp.getState().tabs)).toEqual(["tab-no-resume"]);
    } finally {
      registerPlugins([]);
      dispose();
    }
  });

  it("serializes consecutive schedules and recurring runs on the same session, supports attachments, and rejects unsupported live images", async () => {
    const images = mockScheduleImages();
    vi.spyOn(mockBridge, "waitForScheduleMinute").mockImplementation(() => new Promise(() => {}));
    const prompts = vi.spyOn(mockBridge, "acpPrompt");
    const dispose = installSchedules();
    try {
      const tabId = "tab-serial-agy";
      const cwd = "/path/to/workspace";
      await mockBridge.acpStart({
        tabId,
        harness: "antigravity",
        cwd,
        resumeSessionId: "agy-serial-1",
        initialConfig: [],
      });
      const sharedTab = makeChatTab({
        id: tabId,
        cwd,
        harness: "antigravity",
        title: "Shared thread",
        live: true,
        chat: createChatState({ cwd, harness: "antigravity", sessionId: "agy-serial-1" }),
      });
      useApp.setState({ tabs: { [tabId]: sharedTab }, activeTabId: tabId });

      // Live ACP tab reporting supportsImages: false rejects image schedules at save time.
      useApp.setState((s) => ({
        tabs: {
          [tabId]: {
            ...s.tabs[tabId],
            chat: { ...s.tabs[tabId].chat, acp: { commands: [], configOptions: [], supportsImages: false } },
          },
        },
      }));
      const clipImage = { id: "clip", name: "shot.png", index: 1, kind: "image" as const, mediaType: "image/png", data: "c2hvdA==" };
      expect(
        await saveSchedule(
          makeInput({
            cwd,
            message: "Look at image",
            attachments: [clipImage],
            runtime: { harness: "antigravity", mode: "default", model: null, effort: null, acpConfig: {} },
            rule: { frequency: "once", at: Date.now() + 60_000 },
            target: scheduleTargetForTab(sharedTab),
          }),
        ),
      ).toBe(false);
      expect(images.size).toBe(0);

      // Re-enable image support and schedule two consecutive messages + a daily recurring message.
      useApp.setState((s) => ({
        tabs: {
          [tabId]: {
            ...s.tabs[tabId],
            chat: { ...s.tabs[tabId].chat, acp: { commands: [], configOptions: [], supportsImages: true } },
          },
        },
      }));

      const now = Date.now();
      const fileAtt = { id: "f1", kind: "doc" as const, name: "plan.md", index: 1, path: cwd + "/plan.md" };
      expect(
        await saveSchedule(
          makeInput({
            title: "First with attachments",
            message: "Step 1",
            cwd,
            attachments: [clipImage, fileAtt],
            runtime: { harness: "antigravity", mode: "default", model: null, effort: null, acpConfig: {} },
            rule: { frequency: "once", at: now + 60_000 },
            target: scheduleTargetForTab(sharedTab),
          }),
          undefined,
          now,
        ),
      ).toBe(true);
      expect(
        await saveSchedule(
          makeInput({
            title: "Second follow-up",
            message: "Step 2",
            cwd,
            runtime: { harness: "antigravity", mode: "default", model: null, effort: null, acpConfig: {} },
            rule: { frequency: "once", at: now + 120_000 },
            target: scheduleTargetForTab(sharedTab),
          }),
          undefined,
          now,
        ),
      ).toBe(true);

      // Make both due now; First runs first while Second waits, then Second runs automatically once First completes.
      useSchedules.setState((s) => ({
        plans: s.plans.map((p) =>
          p.title === "First with attachments"
            ? { ...p, cursor: now - 120_000, rule: { frequency: "once", at: now - 2_000 } }
            : { ...p, cursor: now - 120_000, rule: { frequency: "once", at: now - 1_000 } },
        ),
      }));

      await waitFor(() =>
        useSchedules.getState().plans.every((p) => p.runs[0]?.status === "completed"),
      );
      expect(prompts.mock.calls.map(([id, text]) => [id, text])).toEqual([
        [tabId, "@plan.md\n\nStep 1"],
        [tabId, "Step 2"],
      ]);
      expect(prompts.mock.calls[0][2]).toEqual([expect.objectContaining({ mediaType: "image/png", data: "c2hvdA==" })]);
      expect(Object.keys(useApp.getState().tabs)).toEqual([tabId]);

      // Recurring daily schedule runs twice in the same tab with distinct run IDs and does not prematurely complete on stale finished timestamp.
      const futureBase = new Date(now + 3 * 86_400_000);
      const day1 = new Date(futureBase.getFullYear(), futureBase.getMonth(), futureBase.getDate(), 9, 0).getTime();
      const day2 = new Date(futureBase.getFullYear(), futureBase.getMonth(), futureBase.getDate() + 1, 9, 0).getTime();
      expect(
        await saveSchedule(
          makeInput({
            title: "Daily in thread",
            message: "Daily status check",
            cwd,
            runtime: { harness: "antigravity", mode: "default", model: null, effort: null, acpConfig: {} },
            rule: { frequency: "daily", time: "09:00" },
            target: scheduleTargetForTab(useApp.getState().tabs[tabId]),
          }),
          undefined,
          day1 - 60_000,
        ),
      ).toBe(true);
      const daily = () => useSchedules.getState().plans.find((p) => p.title === "Daily in thread")!;

      runDueMessages(day1);
      await waitFor(() => daily().runs.length === 1 && daily().runs[0].status === "completed");
      runDueMessages(day2);
      await waitFor(() => daily().runs.length === 2 && daily().runs[0].status === "completed");

      expect(daily().runs[0].id).toBeTruthy();
      expect(daily().runs[1].id).toBeTruthy();
      expect(daily().runs[0].id).not.toBe(daily().runs[1].id);
      expect(daily().runs[0].tabId).toBe(tabId);
      expect(daily().runs[1].tabId).toBe(tabId);
      expect(Object.keys(useApp.getState().tabs)).toEqual([tabId]);

      await useApp.getState().stopProcess(tabId);
    } finally {
      dispose();
      vi.stubGlobal("indexedDB", undefined);
    }
  });

  it("renders session-targeted ScheduleEditor, SchedulesPage rows, and Composer menu consistently without breaking new-chat UI", async () => {
    const tabId = "tab-ui-session";
    const cwd = "/path/to/workspace";
    const chatTab = makeChatTab({
      id: tabId,
      cwd,
      harness: "antigravity",
      title: "API migration",
      live: true,
      acpSkipPermissions: true,
      acpConfig: { mode: "plan", model: "gemini-carbon" },
      chat: {
        ...createChatState({ cwd, harness: "antigravity", sessionId: "agy-ui-1" }),
        acp: {
          commands: [],
          supportsImages: true,
          configOptions: [
            { id: "mode", name: "Mode", currentValue: "default", options: [{ value: "default", name: "Default" }] },
            { id: "model", name: "Model", currentValue: "gemini-carbon", options: [{ value: "gemini-carbon", name: "Carbon" }] },
          ],
        },
      },
    });
    useApp.setState({ tabs: { [tabId]: chatTab }, activeTabId: tabId });

    const target = scheduleTargetForTab(chatTab)!;
    const sessionPlan: ScheduledMessage = {
      ...makeInput({
        title: "Follow up migration",
        cwd,
        runtime: scheduleRuntime("antigravity", cwd, chatTab),
        rule: { frequency: "daily", time: "10:00" },
        target,
      }),
      id: "plan-session-ui",
      antigravityAutoSend: true,
      status: "active",
      cursor: new Date(2026, 6, 1, 8, 0).getTime(),
      runs: [
        { id: "r2", at: new Date(2026, 6, 2, 10, 0).getTime(), tabId, cwd, harness: "antigravity", sessionId: "agy-ui-1", status: "completed" },
        { id: "r1", at: new Date(2026, 6, 1, 10, 0).getTime(), tabId, cwd, harness: "antigravity", sessionId: "agy-ui-1", status: "completed" },
      ],
    };

    expect(scheduleTargetForTab(useApp.getState().welcomeTab)).toBeUndefined();
    const spy = vi.spyOn(scheduleStore, "useSchedules").mockImplementation(((selector?: (state: ReturnType<typeof useSchedules.getState>) => unknown) => {
      const snapshot = { plans: [sessionPlan], ready: true, storageError: false };
      return selector ? selector(snapshot) : snapshot;
    }) as typeof useSchedules);
    try {
      const editorHtml = renderToStaticMarkup(createElement(ScheduleEditor, { source: chatTab, target, close: () => {} }));
      expect(editorHtml).toContain("定时发送到当前会话");
      expect(editorHtml).toContain("目标会话");
      expect(editorHtml).toContain("API migration");
      expect(editorHtml).toContain("沿用当前会话设置");
      expect(editorHtml).toContain("全放行");
      expect(editorHtml).toContain("我允许此消息每次运行时使用完全访问权限");
      expect(editorHtml).toContain("自动发送到此 Antigravity 会话");
      expect(editorHtml).not.toContain('id="schedule-workspace"');

      // Missing target warns cleanly when editing.
      useApp.setState({ tabs: {}, sessions: [], sessionsLoaded: { antigravity: true } });
      const missingHtml = renderToStaticMarkup(createElement(ScheduleEditor, { plan: sessionPlan, close: () => {} }));
      expect(missingHtml).toContain("暂时找不到原会话，可能已被移除");

      // SchedulesPage shows original chat label, borderless chat-bubble open action, and accurate description.
      useApp.setState({ tabs: { [tabId]: chatTab }, activeTabId: tabId });
      const pageHtml = renderToStaticMarkup(createElement(SchedulesPage));
      expect(pageHtml).toContain("原会话：API migration");
      expect(pageHtml).toContain("打开原会话");
      const openButtonMatch = pageHtml.match(/<button[^>]*aria-label="打开原会话"[^>]*>([\s\S]*?)<\/button>/);
      expect(openButtonMatch?.[1]).toBe(renderToStaticMarkup(createElement(IconSideChat, { size: 15 })));
      expect(openButtonMatch?.[1]).not.toBe(renderToStaticMarkup(createElement(IconArrowRight, { size: 15 })));
      expect(pageHtml).toContain("从此处新建会发送到新会话，从聊天创建会发送到原会话");

      // Opening target from SchedulesPage selects the live chat tab.
      useApp.setState({ activeTabId: null });
      await openScheduledTarget(sessionPlan);
      expect(useApp.getState().activeTabId).toBe(tabId);

      // Fresh blank chat tab omits Composer schedule option and keeps runtime switcher unlocked.
      const freshBlank = makeChatTab({ id: "tab-fresh-ui", title: null, live: false, chat: createChatState({ cwd, harness: "antigravity" }) });
      expect(canScheduleInComposer(useApp.getState().welcomeTab)).toBe(false);
      expect(canScheduleInComposer(freshBlank)).toBe(false);
      expect(canScheduleInComposer(chatTab)).toBe(true);
      expect(scheduleTargetForTab(freshBlank)).toBeUndefined();
      const unnamedEstablished = makeChatTab({
        id: "tab-unnamed-established",
        title: null,
        live: true,
        chat: createChatState({ cwd, harness: "antigravity", sessionId: "agy-unnamed-1" }),
      });
      expect(scheduleTargetForTab(unnamedEstablished)).toEqual({
        kind: "session",
        tabId: "tab-unnamed-established",
        sessionId: "agy-unnamed-1",
      });
      expect(
        resolveScheduleTargetTitle({
          cwd,
          runtime: sessionPlan.runtime,
          target: { kind: "session", tabId: "tab-unnamed-established", sessionId: "agy-unnamed-1" },
        }, { tabs: { "tab-unnamed-established": unnamedEstablished }, sessions: [], workspace: useApp.getState().workspace }),
      ).toBe("当前会话");
      const composerHtml = renderToStaticMarkup(createElement(Composer, { tab: freshBlank, visible: false }));
      expect(composerHtml).toContain("Antigravity");
      expect(composerHtml).not.toContain("当前会话已有定时消息");
    } finally {
      spy.mockRestore();
    }
  });

  it("marks a scheduled run interrupted instead of stuck running when send is cancelled cleanly before prompt dispatch", async () => {
    vi.spyOn(mockBridge, "waitForScheduleMinute").mockImplementation(() => new Promise(() => {}));
    const dispose = installSchedules();
    try {
      const tabId = "tab-cancel-start";
      const cwd = "/path/to/workspace";
      const targetTab = makeChatTab({
        id: tabId,
        cwd,
        harness: "antigravity",
        title: "Cancel check",
        live: false,
        chat: createChatState({ cwd, harness: "antigravity", sessionId: "agy-cancel-1" }),
      });
      useApp.setState({ tabs: { [tabId]: targetTab }, activeTabId: tabId });

      // Simulate user interrupting right as process startup finishes cleanly.
      vi.spyOn(mockBridge, "acpStart").mockImplementationOnce(async (args) => {
        useApp.setState((s) => ({
          tabs: {
            ...s.tabs,
            [args.tabId]: {
              ...s.tabs[args.tabId],
              chat: { ...s.tabs[args.tabId].chat, interruptRequested: true, status: "idle" },
            },
          },
        }));
      });

      const now = Date.now();
      const dueAtMs = now + 60_000;
      expect(
        await saveSchedule(
          makeInput({
            title: "Cancelled start",
            message: "Ping once started.",
            cwd,
            runtime: { harness: "antigravity", mode: "default", model: null, effort: null, acpConfig: {} },
            rule: { frequency: "once", at: dueAtMs },
            target: scheduleTargetForTab(targetTab),
          }),
          undefined,
          now,
        ),
      ).toBe(true);

      runDueMessages(dueAtMs);
      const plan = () => useSchedules.getState().plans.find((p) => p.title === "Cancelled start")!;
      await waitFor(() => plan().runs[0]?.status === "interrupted");
      expect(plan().runs[0].status).toBe("interrupted");
    } finally {
      dispose();
    }
  });
});
