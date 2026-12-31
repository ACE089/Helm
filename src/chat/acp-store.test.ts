import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "../bridge/mock";
import type { Bridge, HarnessCatalogChangedPayload, HarnessCatalogResponse, SessionEventPayload, SessionSummary } from "../bridge/types";
import { getHarnessCatalogEntry, loadAcpDefaults, loadHarnessCatalog, saveAcpDefaults, withHarnessCatalogEntry } from "../settings";

const mockBridge = createMockBridge("guard-down");
let dispatchSessionEvent: ((payload: SessionEventPayload) => void) | null = null;
let dispatchCatalogChanged: ((payload: HarnessCatalogChangedPayload) => void) | null = null;

vi.mock("../bridge", () => ({
  bridge: new Proxy({} as Bridge, {
    get(_target, property) {
      if (property === "onSessionEvent") {
        return async (cb: (payload: SessionEventPayload) => void) => {
          dispatchSessionEvent = cb;
          return mockBridge.onSessionEvent(cb);
        };
      }
      if (property === "onHarnessCatalogChanged") {
        return async (callback: (payload: HarnessCatalogChangedPayload) => void) => {
          dispatchCatalogChanged = callback;
          return () => { dispatchCatalogChanged = null; };
        };
      }
      return mockBridge[property as keyof Bridge];
    },
  }),
}));

import { useApp } from "../app-store";

beforeAll(async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("window", { location: { search: "" }, matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("document", { visibilityState: "hidden", documentElement: { dataset: {} } });
  vi.spyOn(mockBridge, "harnessStatus").mockResolvedValue({
    id: "antigravity", label: "Antigravity", installed: false, binPath: null, version: null,
  });
  await useApp.getState().boot();
  useApp.setState({ harnessStatuses: { antigravity: { id: "antigravity", label: "Antigravity", installed: true, binPath: "/mock/agy", version: "1.5.21" } } });
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe("ACP resumed sessions", () => {
  it("does not apply new-chat defaults and sends the user's queued prompt after loading", async () => {
    const defaults = { antigravity: { model: "gemini-carbon", mode: "plan", thought_level: "low" } };
    saveAcpDefaults(defaults);
    useApp.setState({ acpDefaults: defaults });
    const starts = vi.spyOn(mockBridge, "acpStart");
    const prompts = vi.spyOn(mockBridge, "acpPrompt");
    const summary: SessionSummary = {
      id: "agy-demo-1", path: "", cwd: "/Users/demo/app", projectName: "app",
      title: "项目探索", modifiedAtMs: 0, harness: "antigravity",
    };

    await useApp.getState().openSession(summary);
    const tabId = useApp.getState().activeTabId!;
    expect(useApp.getState().tabs[tabId].acpConfig).toEqual({});
    expect(starts).toHaveBeenCalledWith({
      tabId, harness: "antigravity", cwd: "/Users/demo/app", resumeSessionId: "agy-demo-1", initialConfig: [],
    });
    expect(useApp.getState().guard?.canLaunch).toBe(false);
    expect(useApp.getState().tabs[tabId].chat.status).toBe("starting");

    useApp.getState().setDraft("继续这个任务");
    await useApp.getState().send();
    expect(useApp.getState().tabs[tabId].queuedPrompts).toEqual(["继续这个任务"]);
    expect(prompts).not.toHaveBeenCalled();

    await vi.waitFor(() => {
      expect(prompts).toHaveBeenCalledTimes(1);
      expect(prompts).toHaveBeenCalledWith(tabId, "继续这个任务", []);
    }, { timeout: 2000 });
    await vi.waitFor(() => {
      const tab = useApp.getState().tabs[tabId];
      expect(tab.queuedPrompts).toEqual([]);
      expect(tab.chat.status).toBe("idle");
      expect(tab.chat.items.filter((item) => item.kind === "user").map((item) => item.text))
        .toEqual(["请概述这个项目", "继续这个任务"]);
      expect(tab.chat.items.some((item) => item.kind === "turn_end")).toBe(true);
    }, { timeout: 2000 });
    await useApp.getState().stopProcess(tabId);
  });

  it("persists and clears defaults for new chats without changing an existing session", () => {
    const existing = useApp.getState().tabs[useApp.getState().activeTabId!];
    useApp.setState({ activeTabId: null });
    useApp.getState().setHarness("antigravity");
    useApp.getState().setAcpDefault("antigravity", "model", "gemini-neon");
    expect(loadAcpDefaults().antigravity?.model).toBe("gemini-neon");
    expect(useApp.getState().welcomeTab.acpConfig.model).toBe("gemini-neon");
    expect(useApp.getState().tabs[existing.id].acpConfig).toEqual({});

    useApp.getState().setAcpDefault("antigravity", "model", null);
    expect(loadAcpDefaults().antigravity).toEqual({ mode: "plan", thought_level: "low" });
    expect(useApp.getState().welcomeTab.acpConfig.model).toBeUndefined();
    useApp.getState().newChat("/Users/demo/another");
    const newTab = useApp.getState().tabs[useApp.getState().activeTabId!];
    expect(newTab.acpConfig).toEqual({ mode: "plan", thought_level: "low" });
  });

  it("can select the main tab in automatic fullscreen without changing the fullscreen flag", () => {
    const tabId = useApp.getState().activeTabId!;
    useApp.getState().toggleRightPanel(tabId);
    expect(useApp.getState().rightPanels[tabId].fullscreen).toBe(false);
    useApp.getState().selectFullscreenMain(tabId, true);
    expect(useApp.getState().rightPanels[tabId]).toMatchObject({ fullscreen: false, fullscreenMainActive: true });
    useApp.getState().selectFullscreenMain(tabId);
    expect(useApp.getState().rightPanels[tabId]).toMatchObject({ fullscreen: true, fullscreenMainActive: true });
  });

  it("opens a whole-session fork with the source replay and a persistent alias", async () => {
    const source = Object.values(useApp.getState().tabs).find((tab) => tab.chat.sessionId === "agy-demo-1")!;
    await useApp.getState().forkAcpSession(source.id);
    const fork = useApp.getState().tabs[useApp.getState().activeTabId!];
    expect(fork.chat.sessionId).not.toBe(source.chat.sessionId);
    expect(useApp.getState().workspace.sessionAliases[fork.chat.sessionId!]).toBe(`${source.title}（分叉）`);
    await vi.waitFor(() => expect(useApp.getState().tabs[fork.id].chat.status).toBe("idle"), { timeout: 2000 });
    const texts = (tabId: string) => useApp.getState().tabs[tabId].chat.items
      .filter((item) => item.kind === "user").map((item) => item.text);
    expect(texts(fork.id)).toEqual(texts(source.id));
    await useApp.getState().stopProcess(fork.id);
  });

  it("deduplicates concurrent fork clicks and exposes reactive forkingTabs state", async () => {
    const source = Object.values(useApp.getState().tabs).find((tab) => tab.chat.sessionId === "agy-demo-1")!;
    let resolveFork!: (id: string) => void;
    const forkSpy = vi
      .spyOn(mockBridge, "acpForkSession")
      .mockReturnValueOnce(new Promise((resolve) => { resolveFork = resolve; }));

    const p1 = useApp.getState().forkAcpSession(source.id);
    const p2 = useApp.getState().forkAcpSession(source.id);
    const p3 = useApp.getState().forkAcpSession(source.id);

    expect(forkSpy).toHaveBeenCalledTimes(1);
    expect(useApp.getState().forkingTabs[source.id]).toBe("__acp__");

    resolveFork("agy-fork-dedup-1");
    await Promise.all([p1, p2, p3]);

    expect(useApp.getState().forkingTabs[source.id]).toBeUndefined();
    const fork = useApp.getState().tabs[useApp.getState().activeTabId!];
    expect(fork.chat.sessionId).toBe("agy-fork-dedup-1");
    await useApp.getState().stopProcess(fork.id);
    forkSpy.mockRestore();
  });

  it("forks an Antigravity session at an earlier turn using its acpMessageId", async () => {
    const source = Object.values(useApp.getState().tabs).find((tab) => tab.chat.sessionId === "agy-demo-1")!;
    const sourceUsers = source.chat.items.filter((item) => item.kind === "user").map((item) => item.text);
    expect(sourceUsers).toEqual(["请概述这个项目", "继续这个任务"]);

    const assistants = source.chat.items.filter((item) => item.kind === "assistant");
    expect(assistants).toHaveLength(2);
    expect(assistants[0].acpMessageId).toBe("step-1");
    expect(assistants[1].acpMessageId).toBeTruthy();

    let releaseFork!: () => void;
    const originalFork = mockBridge.acpForkSession.bind(mockBridge);
    const forkSpy = vi.spyOn(mockBridge, "acpForkSession").mockImplementationOnce((harness, sessionId, cwd, messageId) =>
      new Promise<string>((resolve, reject) => {
        releaseFork = () => {
          void originalFork(harness, sessionId, cwd, messageId).then(resolve, reject);
        };
      }),
    );

    const pendingFork = useApp.getState().forkAcpSession(source.id, assistants[0].id);
    expect(useApp.getState().forkingTabs[source.id]).toBe(assistants[0].id);
    expect(forkSpy).toHaveBeenCalledWith("antigravity", source.chat.sessionId, source.cwd, "step-1");

    releaseFork();
    await pendingFork;
    expect(useApp.getState().forkingTabs[source.id]).toBeUndefined();

    const fork = useApp.getState().tabs[useApp.getState().activeTabId!];
    await vi.waitFor(() => expect(useApp.getState().tabs[fork.id].chat.status).toBe("idle"), { timeout: 2000 });
    const forkUsers = useApp.getState().tabs[fork.id].chat.items
      .filter((item) => item.kind === "user")
      .map((item) => item.text);
    expect(forkUsers).toEqual(["请概述这个项目"]);
    const forkAssistants = useApp.getState().tabs[fork.id].chat.items.filter((item) => item.kind === "assistant");
    expect(forkAssistants[0].acpMessageId).toBe("step-1");

    // Passing a missing or non-messageId item refuses instead of silently tail-forking.
    forkSpy.mockClear();
    await useApp.getState().forkAcpSession(source.id, "missing-item");
    expect(forkSpy).not.toHaveBeenCalled();

    await useApp.getState().stopProcess(fork.id);
    forkSpy.mockRestore();
  });

  it("remembers thought_level per model and clamps when switching to a model without xhigh", async () => {
    useApp.getState().newChat("/Users/demo/app");
    useApp.getState().setHarness("antigravity");
    await useApp.getState().refreshHarnessModels("antigravity", true);

    const activeId = useApp.getState().activeTabId!;
    // Start on Neon and pick xhigh
    await useApp.getState().setAcpConfig("model", "gemini-neon");
    await useApp.getState().setAcpConfig("thought_level", "xhigh");
    expect(useApp.getState().tabs[activeId].acpConfig.thought_level).toBe("xhigh");
    expect(useApp.getState().acpModelThoughts.antigravity?.["gemini-neon"]).toBe("xhigh");

    // Switch to Carbon (only supports low/medium/high) -> auto-clamps xhigh -> high
    await useApp.getState().setAcpConfig("model", "gemini-carbon");
    expect(useApp.getState().tabs[activeId].acpConfig.model).toBe("gemini-carbon");
    expect(useApp.getState().tabs[activeId].acpConfig.thought_level).toBe("high");

    // Change Carbon to medium -> remembered independently for Carbon
    await useApp.getState().setAcpConfig("thought_level", "medium");
    expect(useApp.getState().acpModelThoughts.antigravity?.["gemini-carbon"]).toBe("medium");

    // Switch back to Neon -> restores Neon's remembered xhigh
    await useApp.getState().setAcpConfig("model", "gemini-neon");
    expect(useApp.getState().tabs[activeId].acpConfig.thought_level).toBe("xhigh");

    // Switch back to Carbon -> restores Carbon's remembered medium
    await useApp.getState().setAcpConfig("model", "gemini-carbon");
    expect(useApp.getState().tabs[activeId].acpConfig.thought_level).toBe("medium");
  });

  it("supports Antigravity Turbo (--dangerously-skip-permissions) on launch and idle reconnect, blocking switches while running", async () => {
    const startSpy = vi.spyOn(mockBridge, "acpStart");
    const stopSpy = vi.spyOn(mockBridge, "acpStopWait");

    useApp.getState().newChat("/Users/demo/app");
    useApp.getState().setHarness("antigravity");
    const tabId = useApp.getState().activeTabId!;

    // Select Turbo before sending -> launches with dangerouslySkipPermissions: true
    await useApp.getState().setAcpConfig("mode", "bypass");
    useApp.getState().setDraft("hello turbo");
    await useApp.getState().send();
    await vi.waitFor(() => expect(useApp.getState().tabs[tabId].chat.status).toBe("idle"), { timeout: 3000 });

    const launchCall = startSpy.mock.calls.find(([args]) => args.tabId === tabId);
    expect(launchCall?.[0].dangerouslySkipPermissions).toBe(true);
    expect(launchCall?.[0].initialConfig.some((c) => c.configId === "mode" && c.value === "bypass")).toBe(false);
    expect(useApp.getState().tabs[tabId].acpSkipPermissions).toBe(true);

    // While running, switching out of Turbo is blocked
    useApp.setState((s) => ({
      tabs: { ...s.tabs, [tabId]: { ...s.tabs[tabId], chat: { ...s.tabs[tabId].chat, status: "running" } } },
    }));
    const stopCountBeforeRunningSwitch = stopSpy.mock.calls.length;
    await useApp.getState().setAcpConfig("mode", "plan");
    expect(stopSpy.mock.calls.length).toBe(stopCountBeforeRunningSwitch);
    expect(useApp.getState().tabs[tabId].acpSkipPermissions).toBe(true);

    // Return to idle -> switching out of Turbo seamlessly reconnects without dangerouslySkipPermissions
    useApp.setState((s) => ({
      tabs: { ...s.tabs, [tabId]: { ...s.tabs[tabId], chat: { ...s.tabs[tabId].chat, status: "idle" } } },
    }));
    await useApp.getState().setAcpConfig("mode", "plan");
    await vi.waitFor(() => expect(useApp.getState().tabs[tabId].chat.status).toBe("idle"), { timeout: 3000 });
    expect(useApp.getState().tabs[tabId].acpSkipPermissions).toBe(false);
    const reconnectNormal = startSpy.mock.calls[startSpy.mock.calls.length - 1][0];
    expect(reconnectNormal.resumeWithoutReplay).toBe(true);
    expect(reconnectNormal.dangerouslySkipPermissions).toBe(false);
    expect(reconnectNormal.initialConfig).toContainEqual({ configId: "mode", value: "plan" });

    // Idle switch back into Turbo -> seamlessly reconnects with dangerouslySkipPermissions: true
    await useApp.getState().setAcpConfig("mode", "bypass");
    await vi.waitFor(() => expect(useApp.getState().tabs[tabId].chat.status).toBe("idle"), { timeout: 3000 });
    expect(useApp.getState().tabs[tabId].acpSkipPermissions).toBe(true);
    const reconnectTurbo = startSpy.mock.calls[startSpy.mock.calls.length - 1][0];
    expect(reconnectTurbo.resumeWithoutReplay).toBe(true);
    expect(reconnectTurbo.dangerouslySkipPermissions).toBe(true);

    await useApp.getState().stopProcess(tabId);
    startSpy.mockRestore();
    stopSpy.mockRestore();
  });
});

describe("ACP side chat lifecycle", () => {
  it("deletes a fork resolved after its thread was closed without starting a process", async () => {
    const mainId = Object.values(useApp.getState().tabs).find((tab) => tab.harness === "antigravity" && tab.chat.sessionId)?.id;
    expect(mainId).toBeTruthy();
    let resolveFork!: (id: string) => void;
    const fork = vi.spyOn(mockBridge, "acpForkSession").mockReturnValueOnce(new Promise((resolve) => { resolveFork = resolve; }));
    const start = vi.spyOn(mockBridge, "acpStart");
    const remove = vi.spyOn(mockBridge, "acpDeleteSessions").mockResolvedValueOnce(1);
    const threadId = useApp.getState().createSideChatThread(mainId)!;
    const sending = useApp.getState().sendSideChat("question", mainId, threadId);
    expect(fork).toHaveBeenCalled();
    useApp.getState().closeSideChatThread(threadId, mainId!);
    resolveFork("test-fork-closed");
    await sending;
    expect(start.mock.calls.some(([args]) => args.tabId.includes(threadId))).toBe(false);
    expect(remove).toHaveBeenCalledWith("antigravity", ["test-fork-closed"]);
    expect(useApp.getState().workspace.acpSideSessionIds).not.toContain("test-fork-closed");
    fork.mockRestore();
    start.mockRestore();
    remove.mockRestore();
  });

  it("stops a process started after its thread was closed during attachment", async () => {
    const mainId = Object.values(useApp.getState().tabs).find((tab) => tab.harness === "antigravity" && tab.chat.sessionId)!.id;
    let finishStart!: () => void;
    const start = vi.spyOn(mockBridge, "acpStart").mockReturnValueOnce(new Promise((resolve) => { finishStart = resolve; }));
    start.mockClear();
    const stop = vi.spyOn(mockBridge, "acpStopWait");
    const prompt = vi.spyOn(mockBridge, "acpPrompt");
    const remove = vi.spyOn(mockBridge, "acpDeleteSessions");
    const threadId = useApp.getState().createSideChatThread(mainId)!;
    const sending = useApp.getState().sendSideChat("question", mainId, threadId);
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    const procId = start.mock.calls.find(([args]) => args.tabId.includes(threadId))![0].tabId;
    useApp.getState().closeSideChatThread(threadId, mainId);
    await Promise.resolve();
    expect(remove).not.toHaveBeenCalled();
    finishStart();
    await sending;
    expect(stop.mock.calls.filter(([id]) => id === procId).length).toBeGreaterThanOrEqual(2);
    expect(prompt.mock.calls.some(([id]) => id === procId)).toBe(false);
    expect(remove).toHaveBeenCalled();
    start.mockRestore();
    stop.mockRestore();
    prompt.mockRestore();
    remove.mockRestore();
  });

  it("stops startup safely and reuses the fork when the thread is restarted", async () => {
    const mainId = Object.values(useApp.getState().tabs).find((tab) => tab.harness === "antigravity" && tab.chat.sessionId)!.id;
    const fork = vi.spyOn(mockBridge, "acpForkSession");
    const cancel = vi.spyOn(mockBridge, "acpCancel");
    const prompt = vi.spyOn(mockBridge, "acpPrompt");
    fork.mockClear();
    cancel.mockClear();
    prompt.mockClear();
    const threadId = useApp.getState().createSideChatThread(mainId)!;
    const firstSend = useApp.getState().sendSideChat("first", mainId, threadId);
    await vi.waitFor(() => expect(prompt).toHaveBeenCalled());
    expect(useApp.getState().sideChats[mainId].threads.find((item) => item.id === threadId)?.chat.status).toBe("starting");
    const forkId = useApp.getState().sideChats[mainId].threads.find((item) => item.id === threadId)!.acpSessionId!;
    await useApp.getState().stopSideChat(mainId, threadId);
    await firstSend;
    expect(cancel).not.toHaveBeenCalled();
    expect(useApp.getState().workspace.acpSideSessionIds).toContain(forkId);
    await useApp.getState().sendSideChat("second", mainId, threadId);
    await vi.waitFor(() => {
      expect(useApp.getState().sideChats[mainId].threads.find((item) => item.id === threadId)?.chat.status).toBe("idle");
    }, { timeout: 3000 });
    expect(fork).toHaveBeenCalledTimes(1);
    expect(useApp.getState().sideChats[mainId].threads.find((item) => item.id === threadId)?.acpSessionId).toBe(forkId);
    useApp.getState().closeSideChatThread(threadId, mainId);
    await vi.waitFor(() => expect(useApp.getState().workspace.acpSideSessionIds).not.toContain(forkId));
    fork.mockRestore();
    cancel.mockRestore();
    prompt.mockRestore();
  });

  it("finishes stopping a delayed attachment before restarting the same thread", async () => {
    const mainId = Object.values(useApp.getState().tabs).find((tab) => tab.harness === "antigravity" && tab.chat.sessionId)!.id;
    const originalStart = mockBridge.acpStart.bind(mockBridge);
    let finishStart!: () => void;
    const deferred = new Promise<void>((resolve) => { finishStart = resolve; });
    const start = vi.spyOn(mockBridge, "acpStart").mockImplementationOnce(async (args) => {
      await deferred;
      await originalStart(args);
    });
    start.mockClear();
    const threadId = useApp.getState().createSideChatThread(mainId)!;
    const firstSend = useApp.getState().sendSideChat("first", mainId, threadId);
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    await useApp.getState().stopSideChat(mainId, threadId);
    const secondSend = useApp.getState().sendSideChat("second", mainId, threadId);
    await Promise.resolve();
    expect(start).toHaveBeenCalledTimes(1);
    finishStart();
    await Promise.all([firstSend, secondSend]);
    await vi.waitFor(() => {
      expect(useApp.getState().sideChats[mainId].threads.find((item) => item.id === threadId)?.chat.status).toBe("idle");
    }, { timeout: 3000 });
    expect(start).toHaveBeenCalledTimes(2);
    const id = useApp.getState().sideChats[mainId].threads.find((item) => item.id === threadId)!.acpSessionId!;
    useApp.getState().closeSideChatThread(threadId, mainId);
    await vi.waitFor(() => expect(useApp.getState().workspace.acpSideSessionIds).not.toContain(id));
    start.mockRestore();
  });

  it("returns the thread to idle with an error when fork creation fails", async () => {
    const mainId = Object.values(useApp.getState().tabs).find((tab) => tab.harness === "antigravity" && tab.chat.sessionId)!.id;
    const fork = vi.spyOn(mockBridge, "acpForkSession").mockRejectedValueOnce(new Error("fork failed"));
    const threadId = useApp.getState().createSideChatThread(mainId)!;
    await useApp.getState().sendSideChat("question", mainId, threadId);
    const thread = useApp.getState().sideChats[mainId].threads.find((item) => item.id === threadId)!;
    expect(thread.live).toBe(false);
    expect(thread.chat.status).toBe("idle");
    expect(thread.chat.items.some((item) => item.kind === "notice" && item.text.includes("无法开启侧边聊天：fork failed"))).toBe(true);
    useApp.getState().closeSideChatThread(threadId, mainId);
    fork.mockRestore();
  });

  it("surfaces tool permission requests in side chat for explicit approval or denial and deletes the side fork on close", async () => {
    const mainId = Object.values(useApp.getState().tabs).find((tab) => tab.harness === "antigravity" && tab.chat.sessionId)!.id;
    const response = vi.spyOn(mockBridge, "acpRespondPermission");
    const remove = vi.spyOn(mockBridge, "acpDeleteSessions");
    const threadId = useApp.getState().createSideChatThread(mainId)!;

    // 1. User approves a tool permission in side chat
    await useApp.getState().sendSideChat("edit", mainId, threadId);
    let approveRequestId = "";
    await vi.waitFor(() => {
      const thread = useApp.getState().sideChats[mainId].threads.find((item) => item.id === threadId)!;
      expect(thread.chat.pending).toHaveLength(1);
      approveRequestId = thread.chat.pending[0].requestId;
    }, { timeout: 3000 });
    expect(response).not.toHaveBeenCalled();

    await useApp.getState().respondAcp(approveRequestId, "allow", mainId, threadId);
    await vi.waitFor(() => {
      const thread = useApp.getState().sideChats[mainId].threads.find((item) => item.id === threadId)!;
      expect(thread.chat.status).toBe("idle");
      expect(thread.chat.pending).toEqual([]);
      const tools = thread.chat.items.flatMap((item) => item.kind === "assistant" ? item.blocks.filter((block) => block.kind === "tool") : []);
      expect(tools.some((tool) => tool.status === "done")).toBe(true);
    }, { timeout: 3000 });
    expect(response).toHaveBeenCalledWith(expect.stringContaining(threadId), approveRequestId, "allow");

    // 2. User denies a tool permission in side chat
    await useApp.getState().sendSideChat("edit", mainId, threadId);
    let denyRequestId = "";
    await vi.waitFor(() => {
      const thread = useApp.getState().sideChats[mainId].threads.find((item) => item.id === threadId)!;
      expect(thread.chat.pending).toHaveLength(1);
      denyRequestId = thread.chat.pending[0].requestId;
    }, { timeout: 3000 });

    await useApp.getState().respondAcp(denyRequestId, "deny", mainId, threadId);
    await vi.waitFor(() => {
      const thread = useApp.getState().sideChats[mainId].threads.find((item) => item.id === threadId)!;
      expect(thread.chat.status).toBe("idle");
      expect(thread.chat.pending).toEqual([]);
      const tools = thread.chat.items.flatMap((item) => item.kind === "assistant" ? item.blocks.filter((block) => block.kind === "tool") : []);
      expect(tools.some((tool) => tool.status === "denied")).toBe(true);
    }, { timeout: 3000 });
    expect(response).toHaveBeenCalledWith(expect.stringContaining(threadId), denyRequestId, "deny");

    const id = useApp.getState().sideChats[mainId].threads.find((item) => item.id === threadId)!.acpSessionId!;
    expect(useApp.getState().workspace.acpSideSessionIds).toContain(id);
    useApp.getState().closeSideChatThread(threadId, mainId);
    await vi.waitFor(() => expect(remove).toHaveBeenCalledWith("antigravity", [id]));
    await vi.waitFor(() => expect(useApp.getState().workspace.acpSideSessionIds).not.toContain(id));
    response.mockRestore();
    remove.mockRestore();
  });

  it("asks in side chat by reusing an empty tab or opening a new one, and sends structured quotes", async () => {
    const mainId = Object.values(useApp.getState().tabs).find((tab) => tab.harness === "antigravity" && tab.chat.sessionId)!.id;
    const promptSpy = vi.spyOn(mockBridge, "acpPrompt");
    promptSpy.mockClear();

    const emptyThreadId = useApp.getState().createSideChatThread(mainId)!;
    useApp.getState().askInSideChat("  First line\n  Second line  ", mainId);
    let panel = useApp.getState().sideChats[mainId];
    expect(panel.activeId).toBe(emptyThreadId);
    let thread = panel.threads.find((item) => item.id === emptyThreadId)!;
    expect(thread.quotes).toHaveLength(1);
    expect(thread.quotes![0].text).toBe("  First line\n  Second line");
    expect(thread.focusSeq).toBe(1);

    // Asking again while still empty stacks onto the same empty thread
    useApp.getState().askInSideChat("Second snippet", mainId);
    thread = useApp.getState().sideChats[mainId].threads.find((item) => item.id === emptyThreadId)!;
    expect(thread.quotes).toHaveLength(2);
    expect(thread.focusSeq).toBe(2);

    // Removing one quote leaves the other intact
    useApp.getState().removeSideChatQuote(thread.quotes![1].id, mainId, emptyThreadId);
    thread = useApp.getState().sideChats[mainId].threads.find((item) => item.id === emptyThreadId)!;
    expect(thread.quotes).toHaveLength(1);

    // Sending serializes quote markdown + question and clears quotes
    useApp.getState().setSideChatDraft("Explain this difference", mainId, emptyThreadId);
    await useApp.getState().sendSideChat(undefined, mainId, emptyThreadId);
    await vi.waitFor(() => {
      const latest = useApp.getState().sideChats[mainId].threads.find((item) => item.id === emptyThreadId)!;
      expect(latest.chat.status).toBe("idle");
    }, { timeout: 3000 });

    const sentCall = promptSpy.mock.calls.find(([id]) => id.includes(emptyThreadId));
    expect(sentCall?.[1]).toBe(">   First line\n>   Second line\n\nExplain this difference");
    thread = useApp.getState().sideChats[mainId].threads.find((item) => item.id === emptyThreadId)!;
    expect(thread.quotes).toEqual([]);
    expect(thread.title).toBe("Explain this diffe");
    const userItem = thread.chat.items.find((item) => item.kind === "user");
    expect(userItem?.kind === "user" && userItem.segments?.[0].type).toBe("quote");

    // Asking again now that the previous thread has messages opens a fresh thread
    useApp.getState().askInSideChat("Another quote", mainId);
    panel = useApp.getState().sideChats[mainId];
    expect(panel.activeId).not.toBe(emptyThreadId);
    const freshThread = panel.threads.find((item) => item.id === panel.activeId)!;
    expect(freshThread.quotes).toHaveLength(1);
    expect(freshThread.quotes![0].text).toBe("Another quote");

    useApp.getState().closeSideChatThread(freshThread.id, mainId);
    useApp.getState().closeSideChatThread(emptyThreadId, mainId);
    promptSpy.mockRestore();
  });

  it("keeps a side-session ID when deletion fails", async () => {
    const mainId = Object.values(useApp.getState().tabs).find((tab) => tab.harness === "antigravity" && tab.chat.sessionId)!.id;
    const remove = vi.spyOn(mockBridge, "acpDeleteSessions").mockRejectedValueOnce(new Error("delete failed"));
    const threadId = useApp.getState().createSideChatThread(mainId)!;
    await useApp.getState().sendSideChat("question", mainId, threadId);
    await vi.waitFor(() => {
      expect(useApp.getState().sideChats[mainId].threads.find((item) => item.id === threadId)?.chat.status).toBe("idle");
    }, { timeout: 3000 });
    const id = useApp.getState().sideChats[mainId].threads.find((item) => item.id === threadId)!.acpSessionId!;
    useApp.getState().closeSideChatThread(threadId, mainId);
    await vi.waitFor(() => expect(remove).toHaveBeenCalledWith("antigravity", [id]));
    expect(useApp.getState().workspace.acpSideSessionIds).toContain(id);
    remove.mockRestore();
  });

  it("retains the fork when its process has not exited", async () => {
    const mainId = Object.values(useApp.getState().tabs).find((tab) => tab.harness === "antigravity" && tab.chat.sessionId)!.id;
    const threadId = useApp.getState().createSideChatThread(mainId)!;
    await useApp.getState().sendSideChat("question", mainId, threadId);
    const id = useApp.getState().sideChats[mainId].threads.find((item) => item.id === threadId)!.acpSessionId!;
    const stop = vi.spyOn(mockBridge, "acpStopWait").mockResolvedValueOnce(false);
    const remove = vi.spyOn(mockBridge, "acpDeleteSessions");
    useApp.getState().closeSideChatThread(threadId, mainId);
    await vi.waitFor(() => expect(stop).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(remove).not.toHaveBeenCalled();
    expect(useApp.getState().workspace.acpSideSessionIds).toContain(id);
    stop.mockRestore();
    remove.mockRestore();
    await mockBridge.acpStopWait(`btw:${mainId}:${threadId}`);
    await mockBridge.acpDeleteSessions("antigravity", [id]);
    useApp.setState((state) => ({ workspace: { ...state.workspace,
      acpSideSessionIds: state.workspace.acpSideSessionIds.filter((item) => item !== id) } }));
  });
});

describe("ACP usage and commands", () => {
  it("converts quota buckets and respects the refresh interval", async () => {
    const usage = vi.spyOn(mockBridge, "harnessUsage");
    useApp.setState({ harnessUsage: {} });
    await useApp.getState().refreshHarnessUsage("antigravity");
    const cached = useApp.getState().harnessUsage.antigravity!;
    expect(cached.windows).toHaveLength(4);
    expect(cached.windows[0]).toMatchObject({ key: "gemini-weekly", group: "Gemini Models", label: "每周额度" });
    expect(cached.windows[0].usedPercent).toBeCloseTo(71.83169424533844);
    expect(cached.windows[1].label).toBe("5 小时额度");
    expect(cached.windows[3].resetsAtMs).toBeUndefined();
    await useApp.getState().refreshHarnessUsage("antigravity");
    expect(usage).toHaveBeenCalledTimes(1);
    useApp.setState({ harnessUsage: { antigravity: { ...cached, fetchedAtMs: Date.now() - 61_000 } } });
    await useApp.getState().refreshHarnessUsage("antigravity");
    expect(usage).toHaveBeenCalledTimes(2);
    await useApp.getState().refreshHarnessUsage("antigravity", "force");
    expect(usage).toHaveBeenCalledTimes(3);
    usage.mockRestore();
  });

  it("does not send CLI slash commands as ACP prompts", async () => {
    const tab = Object.values(useApp.getState().tabs).find((item) => item.harness === "antigravity" && item.chat.sessionId)!;
    useApp.setState({ activeTabId: tab.id });
    const prompt = vi.spyOn(mockBridge, "acpPrompt");
    for (const command of ["/usage", "/fork", "/rewind"]) {
      useApp.getState().setDraft(command);
      await useApp.getState().send();
    }
    expect(prompt).not.toHaveBeenCalled();
    useApp.getState().setDraft("");
    prompt.mockRestore();
  });

  it("does not delete a conversation while its process is still exiting", async () => {
    const tab = Object.values(useApp.getState().tabs).find((item) => item.harness === "antigravity" && item.chat.sessionId)!;
    useApp.setState((state) => {
      const sideChats = { ...state.sideChats };
      delete sideChats[tab.id];
      return { sideChats };
    });
    const stop = vi.spyOn(mockBridge, "acpStopWait").mockResolvedValueOnce(false);
    const remove = vi.spyOn(mockBridge, "acpDeleteSessions");
    expect(await useApp.getState().deleteArchivedSession(tab.chat.sessionId!)).toBe(false);
    expect(remove).not.toHaveBeenCalled();
    expect(useApp.getState().toast?.text).toBe("会话仍在退出，请稍后再删");
    useApp.setState((state) => ({ workspace: { ...state.workspace, archivedIds: [tab.chat.sessionId!] } }));
    stop.mockResolvedValueOnce(false);
    expect(await useApp.getState().deleteAllArchivedSessions()).toBe(0);
    expect(remove).not.toHaveBeenCalled();
    expect(useApp.getState().workspace.archivedIds).toContain(tab.chat.sessionId);
    expect(useApp.getState().toast?.text).toBe("会话仍在退出，请稍后再删");
    stop.mockRestore();
    remove.mockRestore();
  });
});

describe("ACP model catalog resilience", () => {
  it("populates model and thought_level before first session and repairs corrupted mode-only catalogs", async () => {
    const modeOnly = {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: "default",
      options: [
        { value: "default", name: "Default" },
        { value: "plan", name: "Plan" },
      ],
    };

    // Fresh catalog before any ACP session starts
    useApp.setState({ harnessCatalog: {} });
    await useApp.getState().refreshHarnessModels("antigravity", true);
    const fresh = useApp.getState().harnessCatalog.antigravity!;
    expect(fresh.configOptions.map((o) => o.id)).toEqual(["model", "thought_level"]);
    expect(fresh.configOptions[0].options.map((o) => o.value)).toEqual([
      "gemini-neon",
      "gemini-carbon",
      "claude-sonnet",
    ]);

    // An arbitrarily old cache is still usable, including mode-only entries from earlier versions.
    const modelsSpy = vi.spyOn(mockBridge, "harnessModels");
    modelsSpy.mockClear();
    useApp.setState({
      harnessCatalog: {
        antigravity: {
          configOptions: [modeOnly],
          modelCapabilities: fresh.modelCapabilities,
          updatedAtMs: 1,
        },
      },
    });
    await useApp.getState().refreshHarnessModels("antigravity");
    expect(modelsSpy).not.toHaveBeenCalled();
    const repaired = useApp.getState().harnessCatalog.antigravity!;
    expect(repaired.configOptions.map((o) => o.id)).toEqual(["model", "thought_level", "mode"]);
    modelsSpy.mockRestore();
  });

  it("keeps catalog model and thought_level when an ACP session emits mode-only configOptions", async () => {
    useApp.setState({ harnessCatalog: {} });
    await useApp.getState().refreshHarnessModels("antigravity", true);
    useApp.getState().newChat("/Users/demo/app");
    useApp.getState().setHarness("antigravity");
    const tabId = useApp.getState().activeTabId!;

    dispatchSessionEvent?.({
      tabId,
      event: {
        kind: "acp_ready",
        sessionId: "agy-degraded-1",
        loaded: false,
        agentName: "Antigravity",
        agentVersion: "1.5.30",
        supportsImages: true,
        configOptions: [
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: "auto",
            options: [{ value: "default", name: "Default" }, { value: "auto", name: "Auto" }],
          },
        ],
      },
    });

    await vi.waitFor(() => {
      const catalog = useApp.getState().harnessCatalog.antigravity!;
      expect(catalog.configOptions.map((o) => o.id)).toEqual(["model", "thought_level", "mode"]);
      expect(catalog.configOptions[2].currentValue).toBe("");
      expect(useApp.getState().tabs[tabId].chat.acp?.configOptions[0].currentValue).toBe("auto");
    });
  });

  it("flushes ACP config updates so remembered xhigh thought_level is applied on live model switches", async () => {
    useApp.getState().newChat("/Users/demo/app");
    useApp.getState().setHarness("antigravity");
    const tabId = useApp.getState().activeTabId!;
    useApp.setState((s) => ({
      acpModelThoughts: { ...s.acpModelThoughts, antigravity: { "gemini-neon": "xhigh" } },
    }));
    await useApp.getState().setAcpConfig("model", "gemini-carbon");
    useApp.getState().setDraft("hi");
    await useApp.getState().send();
    await vi.waitFor(() => expect(useApp.getState().tabs[tabId].chat.status).toBe("idle"), { timeout: 3000 });

    const setSpy = vi.spyOn(mockBridge, "acpSetConfig");
    setSpy.mockClear();
    await useApp.getState().setAcpConfig("model", "gemini-neon");
    expect(setSpy).toHaveBeenNthCalledWith(1, tabId, "model", "gemini-neon");
    expect(setSpy).toHaveBeenNthCalledWith(2, tabId, "thought_level", "xhigh");
    setSpy.mockRestore();
    await useApp.getState().stopProcess(tabId);
  });

  it("honors Antigravity server default thought_level on live model switch when no preference is saved", async () => {
    useApp.getState().newChat("/Users/demo/app");
    useApp.getState().setHarness("antigravity");
    const tabId = useApp.getState().activeTabId!;
    useApp.setState((s) => ({
      acpModelThoughts: { ...s.acpModelThoughts, antigravity: {} },
    }));
    await useApp.getState().setAcpConfig("model", "gemini-neon");
    await useApp.getState().setAcpConfig("thought_level", "high");
    // Clear remembered preference for target model gemini-carbon so server default applies.
    useApp.setState((s) => ({
      acpModelThoughts: { ...s.acpModelThoughts, antigravity: { "gemini-neon": "high" } },
    }));
    useApp.getState().setDraft("hi");
    await useApp.getState().send();
    await vi.waitFor(() => expect(useApp.getState().tabs[tabId].chat.status).toBe("idle"), { timeout: 3000 });

    const setSpy = vi.spyOn(mockBridge, "acpSetConfig").mockImplementationOnce(async (id, configId, value) => {
      expect(id).toBe(tabId);
      expect(configId).toBe("model");
      expect(value).toBe("gemini-carbon");
      dispatchSessionEvent?.({
        tabId,
        event: {
          kind: "acp_config",
          configOptions: [
            {
              id: "model",
              name: "模型",
              category: "model",
              type: "select",
              currentValue: "gemini-carbon",
              options: [
                { value: "gemini-neon", name: "Gemini Neon" },
                { value: "gemini-carbon", name: "Gemini Carbon" },
              ],
            },
            {
              id: "thought_level",
              name: "思考强度",
              category: "thought_level",
              type: "select",
              currentValue: "medium",
              options: [
                { value: "low", name: "Low" },
                { value: "medium", name: "Medium" },
                { value: "high", name: "High" },
              ],
            },
          ],
        },
      });
    });

    await useApp.getState().setAcpConfig("model", "gemini-carbon");
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(setSpy).toHaveBeenCalledWith(tabId, "model", "gemini-carbon");
    expect(useApp.getState().tabs[tabId].acpConfig.thought_level).toBe("medium");
    expect(useApp.getState().acpDefaults.antigravity?.thought_level).toBe("medium");
    setSpy.mockRestore();
    await useApp.getState().stopProcess(tabId);
  });

  it("refreshes a cached catalog when the CLI version changes", async () => {
    const modelsSpy = vi.spyOn(mockBridge, "harnessModels");
    useApp.setState((s) => ({
      harnessStatuses: {
        ...s.harnessStatuses,
        codex: { id: "codex", label: "Codex", installed: true, binPath: "/usr/bin/codex", version: "codex-cli 0.177.4" },
      },
      harnessCatalog: {},
    }));
    await useApp.getState().refreshHarnessModels("codex", true);
    expect(modelsSpy).toHaveBeenCalledTimes(1);
    expect(useApp.getState().harnessCatalog.codex?.agentVersion).toBe("codex-cli 0.177.4");

    // Reusing a known directory hits the cache.
    await useApp.getState().refreshHarnessModels("codex");
    expect(modelsSpy).toHaveBeenCalledTimes(1);

    // Semver equivalent without prefix -> still cache hit.
    useApp.setState((s) => ({
      harnessStatuses: {
        ...s.harnessStatuses,
        codex: { id: "codex", label: "Codex", installed: true, binPath: "/usr/bin/codex", version: "0.177.4" },
      },
    }));
    await useApp.getState().refreshHarnessModels("codex");
    expect(modelsSpy).toHaveBeenCalledTimes(1);

    // The upgraded CLI invalidates the previous version's catalog.
    useApp.setState((s) => ({
      harnessStatuses: {
        ...s.harnessStatuses,
        codex: { id: "codex", label: "Codex", installed: true, binPath: "/usr/bin/codex", version: "codex-cli 0.178.0" },
      },
    }));
    await useApp.getState().refreshHarnessModels("codex");
    expect(modelsSpy).toHaveBeenCalledTimes(2);
    expect(useApp.getState().harnessCatalog.codex?.agentVersion).toBe("codex-cli 0.178.0");
    modelsSpy.mockRestore();
  });

  it("allows /usage in an idle live Antigravity tab when advertised and syncs usage state from the reply", async () => {
    useApp.getState().newChat("/Users/demo/usage");
    useApp.getState().setHarness("antigravity");
    const tabId = useApp.getState().activeTabId!;
    useApp.getState().setDraft("hello");
    await useApp.getState().send();
    await vi.waitFor(() => expect(useApp.getState().tabs[tabId].chat.status).toBe("idle"), { timeout: 3000 });

    dispatchSessionEvent?.({
      tabId,
      event: {
        kind: "acp_update",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [
            { name: "compact", description: "压缩上下文" },
            { name: "usage", description: "Show session token usage and account quota" },
          ],
        },
      },
    });
    await vi.waitFor(() =>
      expect(useApp.getState().tabs[tabId].chat.acp?.commands.some((c) => c.name === "usage")).toBe(true),
    );

    const promptSpy = vi.spyOn(mockBridge, "acpPrompt");
    const usageSpy = vi.spyOn(mockBridge, "harnessUsage");
    useApp.setState({ harnessUsage: {} });

    useApp.getState().setDraft("/usage");
    await useApp.getState().send();
    expect(promptSpy).toHaveBeenCalledWith(tabId, "/usage", []);

    await vi.waitFor(() => {
      const state = useApp.getState();
      const tab = state.tabs[tabId];
      expect(tab.chat.status).toBe("idle");
      expect(tab.chat.contextUsage?.inputTokens).toBe(32000);
      expect(tab.chat.contextUsage?.contextWindow).toBe(200000);
      expect(tab.chat.sessionUsage.inputTokens).toBe(30000);
      expect(tab.chat.sessionUsage.cacheTokens).toBe(20000);
      expect(tab.chat.sessionUsage.outputTokens).toBe(14000);
      expect(state.harnessUsage.antigravity?.windows).toHaveLength(2);
      expect(state.harnessUsage.antigravity?.windows[0].usedPercent).toBeCloseTo(22, 4);
    }, { timeout: 3000 });

    expect(usageSpy).not.toHaveBeenCalled();
    promptSpy.mockRestore();
    usageSpy.mockRestore();
    await useApp.getState().stopProcess(tabId);
  });
});

describe("ACP immediate follow-ups", () => {
  it.each(["antigravity", "codex"] as const)("steers %s only when requested and restores rejected messages", async (harness) => {
    const prompts = vi.spyOn(mockBridge, "acpPrompt").mockResolvedValueOnce(undefined);
    const steers = vi.spyOn(mockBridge, "acpSteer")
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("轮次已结束"));
    useApp.getState().newChat("/Users/demo/steering");
    useApp.getState().setHarness(harness);
    const tabId = useApp.getState().activeTabId!;
    const tab = () => useApp.getState().tabs[tabId];

    try {
      useApp.getState().setDraft("开始任务");
      await useApp.getState().send();
      await vi.waitFor(() => expect(prompts).toHaveBeenLastCalledWith(tabId, "开始任务", []));
      expect(tab().chat.status).toBe("running");

      useApp.getState().setDraft("优先检查测试");
      await useApp.getState().send();
      expect(tab().queuedPrompts).toEqual(["优先检查测试"]);
      expect(steers).not.toHaveBeenCalled();
      await useApp.getState().sendQueuedNow(0, tabId);
      expect(steers).toHaveBeenCalledWith(tabId, "优先检查测试", []);
      expect(tab().queuedPrompts).toEqual([]);
      expect(tab().chat.items).toContainEqual(expect.objectContaining({
        kind: "user", text: "优先检查测试", inlineReply: true,
      }));
      expect(tab().chat.status).toBe("running");

      const image = { id: "steer-image", mediaType: "image/png", data: "YQ==" };
      useApp.getState().enqueuePrompt("", tabId, [image]);
      await useApp.getState().sendQueuedNow(0, tabId);
      expect(steers).toHaveBeenLastCalledWith(tabId, "", [{ mediaType: "image/png", data: "YQ==" }]);
      expect(tab().queuedPrompts).toEqual([""]);
      expect(tab().task?.queuedImages).toEqual([[image]]);
      expect(tab().chat.items.filter((item) => item.kind === "user")).toHaveLength(2);
    } finally {
      steers.mockRestore();
      prompts.mockRestore();
      await useApp.getState().stopProcess(tabId);
    }
  });
});

describe("seamless terminal account switching", () => {
  it("silently recycles idle tabs, discards stale in-flight quota fetches, and resumes without replay on next send", async () => {
    const startSpy = vi.spyOn(mockBridge, "acpStart");
    const stopSpy = vi.spyOn(mockBridge, "acpStopWait");
    let resolveStaleUsage!: (value: { groups: { name: string; description: null; buckets: { id: string; name: string; window: string; remainingFraction: number; resetTime: string | null }[] }[] }) => void;
    const usageSpy = vi.spyOn(mockBridge, "harnessUsage")
      .mockImplementationOnce(() => new Promise((resolve) => { resolveStaleUsage = resolve; }))
      .mockResolvedValueOnce({
        groups: [
          {
            name: "Gemini Models",
            description: null,
            buckets: [
              { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remainingFraction: 1, resetTime: null },
            ],
          },
        ],
      });

    useApp.getState().newChat("/Users/demo/account-switch");
    useApp.getState().setHarness("antigravity");
    const tabId = useApp.getState().activeTabId!;

    try {
      useApp.getState().setDraft("第一次消息");
      await useApp.getState().send();
      await vi.waitFor(() => expect(useApp.getState().tabs[tabId].chat.status).toBe("idle"), { timeout: 3000 });
      expect(useApp.getState().tabs[tabId].live).toBe(true);
      const originalItemCount = useApp.getState().tabs[tabId].chat.items.length;

      // Kick off an old-account quota fetch that settles slowly.
      useApp.setState({ harnessUsage: {} });
      const staleFetch = useApp.getState().refreshHarnessUsage("antigravity", "open");

      // User switches accounts in terminal -> backend notifies harness-auth-changed.
      await useApp.getState().handleHarnessAuthChanged("antigravity", 101);
      expect(stopSpy).toHaveBeenCalledWith(tabId);
      expect(useApp.getState().tabs[tabId].live).toBe(false);
      expect(useApp.getState().tabs[tabId].chat.items.length).toBe(originalItemCount);

      // Fresh Account 2 quota resolves with 100% remaining (0% used).
      await vi.waitFor(() => {
        expect(useApp.getState().harnessUsage.antigravity?.windows[0]?.usedPercent).toBe(0);
      });
      expect(usageSpy).toHaveBeenLastCalledWith("antigravity", true);

      // Late stale Account 1 quota response (0% remaining / 100% used) must be discarded.
      resolveStaleUsage({
        groups: [
          {
            name: "Gemini Models",
            description: null,
            buckets: [
              { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remainingFraction: 0, resetTime: null },
            ],
          },
        ],
      });
      await staleFetch;
      expect(useApp.getState().harnessUsage.antigravity?.windows[0]?.usedPercent).toBe(0);

      // Sending "继续" seamlessly reconnects with resumeWithoutReplay: true.
      startSpy.mockClear();
      useApp.getState().setDraft("继续");
      await useApp.getState().send();
      await vi.waitFor(() => expect(useApp.getState().tabs[tabId].chat.status).toBe("idle"), { timeout: 3000 });
      expect(startSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          tabId,
          harness: "antigravity",
          resumeWithoutReplay: true,
        }),
      );
    } finally {
      usageSpy.mockRestore();
      stopSpy.mockRestore();
      startSpy.mockRestore();
      await useApp.getState().stopProcess(tabId);
    }
  });

  it("defers recycling busy tabs until the running turn ends and transparently retries auth_stale sends", async () => {
    const startSpy = vi.spyOn(mockBridge, "acpStart");
    const stopSpy = vi.spyOn(mockBridge, "acpStopWait");
    const originalPrompt = mockBridge.acpPrompt.bind(mockBridge);
    const promptSpy = vi.spyOn(mockBridge, "acpPrompt")
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce({ code: "auth_stale", message: "检测到账号已切换，正在重新连接会话" })
      .mockImplementation(originalPrompt);
    const usageSpy = vi.spyOn(mockBridge, "harnessUsage").mockResolvedValue({
      groups: [{ name: "Gemini Models", description: null, buckets: [{ id: "g-5h", name: "5h", window: "5h", remainingFraction: 0.9, resetTime: null }] }],
    });

    useApp.getState().newChat("/Users/demo/account-switch-busy");
    useApp.getState().setHarness("antigravity");
    const tabId = useApp.getState().activeTabId!;

    try {
      useApp.getState().setDraft("长任务");
      await useApp.getState().send();
      await vi.waitFor(() => expect(useApp.getState().tabs[tabId].chat.status).toBe("running"));

      // Switch arrives mid-turn -> must not interrupt the running turn, only mark authStale.
      await useApp.getState().handleHarnessAuthChanged("antigravity", 102);
      expect(useApp.getState().tabs[tabId].live).toBe(true);
      expect(useApp.getState().tabs[tabId].authStale).toBe(true);

      // Once the turn finishes, the stale process is recycled silently.
      dispatchSessionEvent!({ tabId, event: { kind: "acp_turn_end", stopReason: "end_turn", usage: null } });
      await vi.waitFor(() => {
        expect(useApp.getState().tabs[tabId].live).toBe(false);
        expect(useApp.getState().tabs[tabId].authStale).toBe(false);
      });

      // Next send reconnects and succeeds; simulate an immediate auth_stale race on send.
      startSpy.mockClear();
      stopSpy.mockClear();
      useApp.getState().setDraft("继续");
      await useApp.getState().send();
      await vi.waitFor(() => expect(useApp.getState().tabs[tabId].chat.status).toBe("idle"), { timeout: 3000 });
      expect(stopSpy).toHaveBeenCalledWith(tabId);
      expect(startSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(useApp.getState().tabs[tabId].lastError).toBe(false);
    } finally {
      usageSpy.mockRestore();
      promptSpy.mockRestore();
      stopSpy.mockRestore();
      startSpy.mockRestore();
      await useApp.getState().stopProcess(tabId);
    }
  });

  it("verifies auth and recycles live session before resending after a quota error", async () => {
    const startSpy = vi.spyOn(mockBridge, "acpStart");
    const stopSpy = vi.spyOn(mockBridge, "acpStopWait");
    const checkSpy = vi.spyOn(mockBridge, "checkHarnessAuth").mockResolvedValueOnce(true);

    useApp.getState().newChat("/Users/demo/account-switch-quota-err");
    useApp.getState().setHarness("antigravity");
    const tabId = useApp.getState().activeTabId!;

    try {
      useApp.getState().setDraft("测试限额");
      await useApp.getState().send();
      await vi.waitFor(() => expect(useApp.getState().tabs[tabId].chat.status).toBe("idle"), { timeout: 3000 });

      // Simulate a turn ending with Individual quota reached error.
      dispatchSessionEvent!({
        tabId,
        event: {
          kind: "acp_error",
          during: "prompt",
          code: -32000,
          message: "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 56m41s.",
          authRequired: false,
        },
      });
      await vi.waitFor(() => expect(useApp.getState().tabs[tabId].lastQuotaOrAuthError).toBe(true));

      startSpy.mockClear();
      stopSpy.mockClear();
      useApp.getState().setDraft("继续");
      await useApp.getState().send();
      await vi.waitFor(() => expect(useApp.getState().tabs[tabId].chat.status).toBe("idle"), { timeout: 3000 });

      expect(checkSpy).toHaveBeenCalledWith("antigravity", true);
      expect(stopSpy).toHaveBeenCalledWith(tabId);
      expect(startSpy).toHaveBeenCalledWith(
        expect.objectContaining({ tabId, harness: "antigravity", resumeWithoutReplay: true }),
      );
    } finally {
      checkSpy.mockRestore();
      stopSpy.mockRestore();
      startSpy.mockRestore();
      await useApp.getState().stopProcess(tabId);
    }
  });
});


describe("discovered harness catalogs", () => {
  it("loads the local Kimi, Pi, and OpenCode choices before any chat starts", async () => {
    const models = vi.spyOn(mockBridge, "harnessCatalog");
    const start = vi.spyOn(mockBridge, "acpStart");
    const state = useApp.getState();
    useApp.setState({ harnessCatalog: {} });
    const cwd = "/path/to/workspace";
    await Promise.all((["kimi", "pi", "opencode"] as const).map((harness) => state.refreshHarnessModels(harness, true, cwd)));
    expect(models.mock.calls).toEqual([["kimi", undefined], ["pi", cwd], ["opencode", cwd]]);
    expect(start).not.toHaveBeenCalled();
    const persisted = loadHarnessCatalog();
    expect(getHarnessCatalogEntry(persisted, "kimi", cwd)).toMatchObject({ defaultMode: "default", defaultModel: "flash" });
    expect(getHarnessCatalogEntry(persisted, "pi", cwd)?.configOptions[0].options[0].value).toBe("demo:fast");
    expect(getHarnessCatalogEntry(persisted, "opencode", cwd)?.configOptions[0].options[0].value).toBe("demo/fast");
    expect(getHarnessCatalogEntry(persisted, "pi", "/path/to/other")).toBeUndefined();
    start.mockRestore();
    models.mockRestore();
  });

  it("coalesces requests within one directory and keeps late results scoped", async () => {
    const left = "/path/to/left";
    const right = "/path/to/right";
    const app = useApp.getState;
    let releaseLeft!: (response: HarnessCatalogResponse) => void;
    const leftResponse = new Promise<HarnessCatalogResponse>((resolve) => { releaseLeft = resolve; });
    const models = vi.spyOn(mockBridge, "harnessCatalog").mockImplementation(async (_harness, cwd) =>
      cwd === left ? leftResponse : { models: [{ id: "demo:right", name: "Right", thoughtLevels: [] }] },
    );
    const first = app().refreshHarnessModels("pi", true, left);
    const duplicate = app().refreshHarnessModels("pi", true, `${left}/`);
    await app().refreshHarnessModels("pi", true, right);
    expect(getHarnessCatalogEntry(app().harnessCatalog, "pi", right)?.modelCapabilities?.[0].id).toBe("demo:right");
    releaseLeft({ models: [{ id: "demo:left", name: "Left", thoughtLevels: [] }] });
    await Promise.all([first, duplicate]);
    expect(getHarnessCatalogEntry(app().harnessCatalog, "pi", left)?.modelCapabilities?.[0].id).toBe("demo:left");
    expect(getHarnessCatalogEntry(app().harnessCatalog, "pi", right)?.modelCapabilities?.[0].id).toBe("demo:right");
    for (const cwd of [right, left, right]) await app().refreshHarnessModels("pi", false, cwd);
    expect(models.mock.calls).toEqual([["pi", left], ["pi", right]]);
    models.mockRestore();
  });

  it("watches restored project caches and leaves closed projects for on-demand refresh", async () => {
    const app = useApp.getState;
    const cwd = "/path/to/closed-project";
    const cached = { configOptions: [], modelCapabilities: [], updatedAtMs: 1 };
    useApp.setState((state) => ({ harnessCatalog: withHarnessCatalogEntry(state.harnessCatalog, "opencode", cwd, cached) }));
    const watch = vi.spyOn(mockBridge, "watchHarnessCatalog");
    const models = vi.spyOn(mockBridge, "harnessCatalog");
    await app().refreshHarnessModels("opencode", false, cwd);
    await app().refreshHarnessModels("opencode", false, cwd);
    expect(watch.mock.calls).toEqual([["opencode", cwd]]);
    expect(models).not.toHaveBeenCalled();
    dispatchCatalogChanged?.({ harness: "opencode" });
    await vi.waitFor(() => expect(models).toHaveBeenCalled());
    expect(models).not.toHaveBeenCalledWith("opencode", cwd);
    await app().refreshHarnessModels("opencode", false, cwd);
    expect(models).toHaveBeenCalledWith("opencode", cwd);
    watch.mockRestore();
    models.mockRestore();
  });

  it("drops an obsolete reply after a configuration change and preserves cache on a later failure", async () => {
    const app = useApp.getState;
    let release!: (response: HarnessCatalogResponse) => void;
    const stale = new Promise<HarnessCatalogResponse>((resolve) => { release = resolve; });
    const models = vi.spyOn(mockBridge, "harnessCatalog")
      .mockImplementationOnce(() => stale)
      .mockResolvedValueOnce({ models: [{ id: "new", name: "New", thoughtLevels: [] }], defaultMode: "auto" })
      .mockRejectedValueOnce(new Error("CLI unavailable"));
    const probe = app().refreshHarnessModels("kimi", true);
    await vi.waitFor(() => expect(models).toHaveBeenCalledTimes(1));
    dispatchCatalogChanged?.({ harness: "kimi" });
    release({ models: [{ id: "old", name: "Old", thoughtLevels: [] }], defaultMode: "yolo" });
    await probe;
    await vi.waitFor(() => expect(app().harnessCatalog.kimi?.defaultMode).toBe("auto"));
    const current = app().harnessCatalog.kimi;
    expect(current?.modelCapabilities?.map((model) => model.id)).toEqual(["new"]);
    await app().refreshHarnessModels("kimi", true);
    expect(app().harnessCatalog.kimi).toBe(current);
    expect(models).toHaveBeenCalledTimes(3);
    models.mockRestore();
  });
});
