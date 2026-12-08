import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "../bridge/mock";
import type { Bridge, SessionSummary } from "../bridge/types";
import { loadAcpDefaults, saveAcpDefaults } from "../settings";

const mockBridge = createMockBridge("guard-down");

vi.mock("../bridge", () => ({
  bridge: new Proxy({} as Bridge, {
    get(_target, property) {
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

  it("rejects permission requests and deletes the side fork on close", async () => {
    const mainId = Object.values(useApp.getState().tabs).find((tab) => tab.harness === "antigravity" && tab.chat.sessionId)!.id;
    const response = vi.spyOn(mockBridge, "acpRespondPermission");
    const remove = vi.spyOn(mockBridge, "acpDeleteSessions");
    const threadId = useApp.getState().createSideChatThread(mainId)!;
    await useApp.getState().sendSideChat("edit", mainId, threadId);
    await vi.waitFor(() => {
      const thread = useApp.getState().sideChats[mainId].threads.find((item) => item.id === threadId)!;
      expect(thread.chat.status).toBe("idle");
      expect(thread.chat.pending).toEqual([]);
      const tools = thread.chat.items.flatMap((item) => item.kind === "assistant" ? item.blocks.filter((block) => block.kind === "tool") : []);
      expect(tools.some((tool) => tool.status === "denied")).toBe(true);
    }, { timeout: 3000 });
    expect(response).toHaveBeenCalledWith(expect.stringContaining(threadId), expect.any(String), "deny");
    const id = useApp.getState().sideChats[mainId].threads.find((item) => item.id === threadId)!.acpSessionId!;
    expect(useApp.getState().workspace.acpSideSessionIds).toContain(id);
    useApp.getState().closeSideChatThread(threadId, mainId);
    await vi.waitFor(() => expect(remove).toHaveBeenCalledWith("antigravity", [id]));
    await vi.waitFor(() => expect(useApp.getState().workspace.acpSideSessionIds).not.toContain(id));
    response.mockRestore();
    remove.mockRestore();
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
    await useApp.getState().refreshHarnessUsage("antigravity", true);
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
