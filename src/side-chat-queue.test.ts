import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "./bridge/mock";
import type { Bridge, PluginInfo, SessionEventPayload } from "./bridge/types";
import { isEditingQueuedItem, setQueueEdit } from "./chat/queue-edits";
import type { AttachmentItem } from "./chat/composer-model";
import { registerPlugins, type HarnessId } from "./harness";
import { snapshot } from "./tasks";
import { sideChatProcessId, useApp } from "./app-store";

const mock = createMockBridge("claude");
const listeners: Array<(payload: SessionEventPayload) => void> = [];

vi.mock("./bridge", () => ({
  bridge: new Proxy({} as Bridge, { get: (_, key) => mock[key as keyof Bridge] }),
}));

beforeAll(async () => {
  const listen = mock.onSessionEvent.bind(mock);
  vi.spyOn(mock, "onSessionEvent").mockImplementation(async (handler) => {
    listeners.push(handler);
    return listen(handler);
  });
  const storage = new Map<string, string>();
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
  registerPlugins([]);
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.restoreAllMocks();
  registerPlugins([]);
  useApp.setState({
    guardEnabled: false,
    switchingGuard: false,
    localClaudeBin: "/example/claude",
    toast: null,
    plugins: [],
    harnessStatuses: {
      claude: { id: "claude", label: "Claude", installed: true, binPath: "/example/claude", version: "1.0.0" },
      codex: { id: "codex", label: "Codex", installed: true, binPath: "/example/codex", version: "1.0.0" },
      antigravity: { id: "antigravity", label: "Antigravity", installed: true, binPath: "/example/agy", version: "1.6.0" },
      pi: { id: "pi", label: "Pi", installed: true, binPath: "/example/pi-acp", version: "1.0.0" },
      opencode: { id: "opencode", label: "OpenCode", installed: true, binPath: "/example/opencode", version: "1.0.0" },
      kimi: { id: "kimi", label: "Kimi Code", installed: true, binPath: "/example/kimi", version: "1.0.0" },
    },
  });
});

afterEach(() => {
  registerPlugins([]);
});

function emitEvent(tabId: string, event: SessionEventPayload["event"]) {
  for (const listener of listeners) {
    listener({ tabId, event });
  }
}

let tabSeq = 0;

function makeTab(harness: HarnessId): string {
  tabSeq += 1;
  const cwd = `/path/to/workspace-${tabSeq}`;
  useApp.setState({ activeTabId: null });
  useApp.getState().setHarness(harness);
  useApp.getState().newChat(cwd);
  const id = useApp.getState().activeTabId!;
  useApp.setState((s) => ({
    tabs: { ...s.tabs, [id]: { ...s.tabs[id], harness } },
  }));
  return id;
}

function getThread(mainId: string, threadId: string) {
  return useApp.getState().sideChats[mainId]?.threads.find((t) => t.id === threadId);
}

function makeImageAttachment(id = "img-1", data = "YQ==", name = "shot.png"): AttachmentItem {
  return {
    id,
    kind: "image",
    index: 1,
    name,
    mediaType: "image/png",
    data,
  };
}

function makeFileAttachment(id = "file-1", path = "/path/to/workspace-1/src/a.ts", name = "a.ts"): AttachmentItem {
  return {
    id,
    kind: "file",
    index: 1,
    name,
    path,
  };
}

function makePlugin(id: `plugin.${string}`, capabilities: string[]): PluginInfo {
  return {
    id,
    name: id,
    version: "1.0.0",
    apiVersion: "1",
    source: "user",
    root: "/path/to/plugin",
    enabled: true,
    status: "ready",
    message: "",
    capabilities,
    settings: [],
    values: {},
  };
}

function stubIdleRunningSideClaude(mainId: string, threadId: string) {
  const processId = sideChatProcessId(mainId, threadId);
  vi.spyOn(mock, "startSession").mockImplementation(async (args) => {
    emitEvent(args.tabId, {
      kind: "init",
      response: {
        commands: [],
        models: [],
        current_permission_mode: args.mode ?? "default",
      },
    });
  });
  const sendSpy = vi.spyOn(mock, "sendUserMessage").mockResolvedValue(undefined);
  return { processId, sendSpy };
}

function stubRunningSideAcp(mainId: string, threadId: string) {
  const processId = sideChatProcessId(mainId, threadId);
  vi.spyOn(mock, "acpStart").mockImplementation(async (args) => {
    emitEvent(args.tabId, {
      kind: "acp_ready",
      sessionId: `side-sess-${threadId}`,
      loaded: false,
      agentName: null,
      agentVersion: null,
      configOptions: [],
      supportsImages: true,
    });
  });
  const promptSpy = vi.spyOn(mock, "acpPrompt").mockResolvedValue(undefined);
  const steerSpy = vi.spyOn(mock, "acpSteer").mockResolvedValue(undefined);
  promptSpy.mockClear();
  steerSpy.mockClear();
  return { processId, promptSpy, steerSpy };
}

describe("side chat native queued messages and mid-turn steering", () => {
  it("queues draft, quotes, and attachments while running, supports edit/remove, and auto-drains without stealing right-panel focus", async () => {
    const mainId = makeTab("claude");
    const threadId = useApp.getState().createSideChatThread(mainId)!;
    const { processId, sendSpy } = stubIdleRunningSideClaude(mainId, threadId);

    // Start first turn
    useApp.getState().setSideChatDraft("first question", mainId, threadId);
    await useApp.getState().sendSideChat(undefined, mainId, threadId);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(getThread(mainId, threadId)?.chat.status).toBe("running");

    // Queue a second message with a quote + attachment while running
    const img = makeImageAttachment("q-img", "QkJC", "pic.png");
    useApp.setState((s) => ({
      sideChats: {
        ...s.sideChats,
        [mainId]: {
          ...s.sideChats[mainId],
          threads: s.sideChats[mainId].threads.map((t) =>
            t.id === threadId
              ? { ...t, quotes: [{ id: "quote-1", text: "quoted snippet" }] }
              : t,
          ),
        },
      },
    }));
    useApp.getState().setSideChatDraft("second follow-up", mainId, threadId);
    useApp.getState().addSideChatAttachments([img], mainId, threadId);
    await useApp.getState().sendSideChat(undefined, mainId, threadId);

    // Queue a third message, then edit and remove
    useApp.getState().setSideChatDraft("third follow-up", mainId, threadId);
    await useApp.getState().sendSideChat(undefined, mainId, threadId);

    let thread = getThread(mainId, threadId)!;
    expect(thread.draft).toBe("");
    expect(thread.quotes).toEqual([]);
    expect(thread.attachments).toEqual([]);
    expect(thread.queuedPrompts).toHaveLength(2);
    expect(thread.queuedPrompts![0]).toContain("> quoted snippet");
    expect(thread.queuedPrompts![0]).toContain("second follow-up");
    expect(thread.queuedAttachments?.[0]?.map((a) => a.id)).toEqual(["q-img"]);
    expect(thread.queuedIds).toHaveLength(2);

    const firstQueueId = thread.queuedIds![0];
    const secondQueueId = thread.queuedIds![1];
    useApp.getState().updateSideChatQueuedPrompt(0, "updated follow-up", mainId, threadId, [img], firstQueueId);
    useApp.getState().removeSideChatQueuedPrompt(1, mainId, threadId, secondQueueId);

    thread = getThread(mainId, threadId)!;
    expect(thread.queuedPrompts).toEqual(["updated follow-up"]);
    expect(thread.queuedIds).toEqual([firstQueueId]);

    // Switch right workbench to Review before first turn finishes
    useApp.getState().openReviewTab(mainId);
    const activeReviewTabId = useApp.getState().rightPanels[mainId].activeId;
    expect(
      useApp.getState().rightPanels[mainId].tabs.find((t) => t.id === activeReviewTabId)?.kind,
    ).toBe("review");

    // Finish first turn -> second message auto-drains without stealing right-panel active tab
    emitEvent(processId, {
      kind: "cli",
      value: { type: "result", subtype: "success", is_error: false, duration_ms: 100 },
    });

    await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(2));
    expect(sendSpy).toHaveBeenLastCalledWith(processId, "updated follow-up", [
      { mediaType: "image/png", data: "QkJC" },
    ]);
    expect(getThread(mainId, threadId)?.queuedPrompts).toEqual([]);
    expect(useApp.getState().rightPanels[mainId].activeId).toBe(activeReviewTabId);
  });

  it("sends image-only queued side-chat items without an extra fallback text bubble", async () => {
    const mainId = makeTab("claude");
    const threadId = useApp.getState().createSideChatThread(mainId)!;
    const { processId, sendSpy } = stubIdleRunningSideClaude(mainId, threadId);

    useApp.getState().setSideChatDraft("first", mainId, threadId);
    await useApp.getState().sendSideChat(undefined, mainId, threadId);

    const img = makeImageAttachment("only-img", "SU1H", "only.png");
    useApp.getState().addSideChatAttachments([img], mainId, threadId);
    await useApp.getState().sendSideChat(undefined, mainId, threadId);

    expect(getThread(mainId, threadId)?.queuedPrompts).toEqual([""]);
    emitEvent(processId, {
      kind: "cli",
      value: { type: "result", subtype: "success", is_error: false, duration_ms: 80 },
    });

    await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(2));
    expect(sendSpy).toHaveBeenLastCalledWith(processId, "", [
      { mediaType: "image/png", data: "SU1H" },
    ]);
    const userItems = getThread(mainId, threadId)!.chat.items.filter((i) => i.kind === "user");
    expect(userItems[1].text).toBe("");
    expect(userItems[1].images).toHaveLength(1);
  });

  it("injects into running Claude side chat via stdin, clears on isReplay, and restores to queue on exit or send error", async () => {
    const mainId = makeTab("claude");
    const threadId = useApp.getState().createSideChatThread(mainId)!;
    const { processId, sendSpy } = stubIdleRunningSideClaude(mainId, threadId);

    useApp.getState().setSideChatDraft("first claude turn", mainId, threadId);
    await useApp.getState().sendSideChat(undefined, mainId, threadId);

    // Claude starts answering the first turn before mid-turn injection is echoed
    emitEvent(processId, {
      kind: "cli",
      value: {
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "message_start", message: { id: "m-side-1" } },
      },
    });
    emitEvent(processId, {
      kind: "cli",
      value: {
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      },
    });
    emitEvent(processId, {
      kind: "cli",
      value: {
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "working..." } },
      },
    });

    useApp.getState().setSideChatDraft("inject this mid-turn", mainId, threadId);
    await useApp.getState().sendSideChat(undefined, mainId, threadId);
    expect(getThread(mainId, threadId)?.queuedPrompts).toEqual(["inject this mid-turn"]);

    // Click -> to inject into running Claude side chat
    await useApp.getState().sendSideChatQueuedNow(0, mainId, threadId);
    expect(sendSpy).toHaveBeenCalledTimes(2);
    expect(sendSpy).toHaveBeenLastCalledWith(processId, "inject this mid-turn", []);
    expect(getThread(mainId, threadId)?.queuedPrompts).toEqual([]);
    expect(getThread(mainId, threadId)?.injectedPrompts).toEqual(["inject this mid-turn"]);

    // Claude echoes the injected message via isReplay: true
    emitEvent(processId, {
      kind: "cli",
      value: {
        type: "user",
        isReplay: true,
        uuid: "u-replay-1",
        timestamp: new Date().toISOString(),
        message: { role: "user", content: "inject this mid-turn" },
      },
    });
    await vi.waitFor(() => expect(getThread(mainId, threadId)?.injectedPrompts).toEqual([]));

    // Inject another message, simulate sendUserMessage error -> rolls back to front of queue
    sendSpy.mockRejectedValueOnce(new Error("stdin broken"));
    useApp.getState().setSideChatDraft("failed inject", mainId, threadId);
    await useApp.getState().sendSideChat(undefined, mainId, threadId);
    await useApp.getState().sendSideChatQueuedNow(0, mainId, threadId);
    expect(getThread(mainId, threadId)?.injectedPrompts).toEqual([]);
    expect(getThread(mainId, threadId)?.queuedPrompts).toEqual(["failed inject"]);

    // Inject again, then simulate process exit before replay -> restored to front of queue
    await useApp.getState().sendSideChatQueuedNow(0, mainId, threadId);
    expect(getThread(mainId, threadId)?.injectedPrompts).toEqual(["failed inject"]);

    emitEvent(processId, { kind: "exit", code: 1 });
    await vi.waitFor(() => {
      const t = getThread(mainId, threadId)!;
      expect(t.injectedPrompts).toEqual([]);
      expect(t.queuedPrompts).toEqual(["failed inject"]);
      expect(t.live).toBe(false);
    });

    // Clearing side chat empties queued prompts too
    useApp.getState().clearSideChat(mainId, threadId);
    expect(getThread(mainId, threadId)?.queuedPrompts).toEqual([]);
    expect(getThread(mainId, threadId)?.injectedPrompts).toEqual([]);
  });

  it.each(["main", "side"])("restores a failed %s chat injection only once when exit wins the race", async (kind) => {
    const id = makeTab("claude");
    const thread = useApp.getState().createSideChatThread(id)!;
    const { processId, sendSpy } = stubIdleRunningSideClaude(id, thread);
    const main = kind === "main";
    const state = () => main ? useApp.getState().tabs[id] : getThread(id, thread)!;
    const image = makeImageAttachment();
    if (main) {
      useApp.getState().setDraft("first");
      await useApp.getState().send();
      useApp.getState().enqueuePrompt("follow-up", id, undefined, [image]);
    } else {
      useApp.getState().setSideChatDraft("first", id, thread);
      await useApp.getState().sendSideChat(undefined, id, thread);
      useApp.getState().addSideChatAttachments([image], id, thread);
      useApp.getState().setSideChatDraft("follow-up", id, thread);
      await useApp.getState().sendSideChat(undefined, id, thread);
    }
    let rejectWrite!: (err: Error) => void;
    sendSpy.mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectWrite = reject; }));
    const delivery = main
      ? useApp.getState().sendQueuedNow(0, id)
      : useApp.getState().sendSideChatQueuedNow(0, id, thread);
    expect(state().injectedPrompts).toEqual(["follow-up"]);
    const persisted = snapshot(useApp.getState().tabs[id], useApp.getState().sideChats[id].threads)!;
    const recovered = main ? persisted : persisted.sideQueues?.[0];
    expect(recovered?.queuedPrompts).toEqual(["follow-up"]);
    expect(recovered?.queueHold).toBe("uncertain");
    emitEvent(main ? id : processId, { kind: "exit", code: 1 });
    await vi.waitFor(() => expect(state().live).toBe(false));
    rejectWrite(new Error("pipe closed"));
    await delivery;
    expect(state().queuedPrompts).toEqual(["follow-up"]);
    expect(state().queueHold).toBe("uncertain");
    expect(state().injectedPrompts).toEqual([]);
    const queue = main ? useApp.getState().tabs[id].task : getThread(id, thread);
    expect(queue?.queuedIds).toHaveLength(1);
    expect(queue?.queuedAttachments?.[0]?.map((a) => a.id)).toEqual([image.id]);
  });

  it("distinguishes two identical injections with different attachments", async () => {
    const id = makeTab("claude");
    const thread = useApp.getState().createSideChatThread(id)!;
    const { sendSpy } = stubIdleRunningSideClaude(id, thread);
    useApp.getState().setDraft("first");
    await useApp.getState().send();
    let rejectFirst!: (err: Error) => void;
    sendSpy.mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectFirst = reject; }));
    const first = useApp.getState().steerPrompt("same", id, undefined, [makeImageAttachment("one")]);
    await useApp.getState().steerPrompt("same", id, undefined, [makeImageAttachment("two")]);
    rejectFirst(new Error("rejected"));
    await first;
    const tab = useApp.getState().tabs[id];
    expect(tab.task?.queuedAttachments?.[0]?.[0].id).toBe("one");
    expect(tab.injectedAttachments?.[0]?.[0].id).toBe("two");
    expect(tab.injectedIds).toHaveLength(1);
  });

  it("keeps an editing main row in order after an identical earlier row is removed", async () => {
    const id = makeTab("claude");
    const { sendSpy } = stubIdleRunningSideClaude(id, "unused");
    useApp.getState().setDraft("first");
    await useApp.getState().send();
    for (const text of ["same", "same", "later"]) useApp.getState().enqueuePrompt(text, id);
    const tab = () => useApp.getState().tabs[id];
    const row = tab().task!.queuedIds![1];
    setQueueEdit(id, { id: row, index: 1, token: Symbol(), original: "same", value: "updated", attachments: [] });
    useApp.getState().removeQueuedPrompt(0, id);
    expect(isEditingQueuedItem(id, tab().task?.queuedIds)).toBe(true);
    emitEvent(id, { kind: "cli", value: { type: "result", subtype: "success", is_error: false, duration_ms: 20 } });
    await vi.waitFor(() => expect(tab().chat.status).toBe("idle"));
    await useApp.getState().continueQueue(id);
    await useApp.getState().sendQueuedNow(0, id, row);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(tab().queuedPrompts).toEqual(["same", "later"]);
    useApp.getState().updateQueuedPrompt(0, "updated", id, undefined, [], row);
    setQueueEdit(id, undefined);
    await useApp.getState().continueQueue(id);
    expect(sendSpy).toHaveBeenLastCalledWith(id, "updated", []);
    expect(tab().queuedPrompts).toEqual(["later"]);
  });

  it.each(["claude", "codex"] as const)("holds a %s side row during editing and confirms close", async (harness) => {
    const id = makeTab(harness);
    const thread = useApp.getState().createSideChatThread(id)!;
    const processId = sideChatProcessId(id, thread);
    const spy = harness === "claude"
      ? stubIdleRunningSideClaude(id, thread).sendSpy
      : stubRunningSideAcp(id, thread).promptSpy;
    for (const text of ["first", "implement"]) {
      useApp.getState().setSideChatDraft(text, id, thread);
      await useApp.getState().sendSideChat(undefined, id, thread);
    }
    const row = getThread(id, thread)!.queuedIds![0];
    setQueueEdit(processId, { id: row, index: 0, token: Symbol(), original: "implement", value: "review", attachments: [] });
    emitEvent(processId, harness === "claude"
      ? { kind: "cli", value: { type: "result", subtype: "success", is_error: false, duration_ms: 20 } }
      : { kind: "acp_turn_end", stopReason: "end_turn", usage: null });
    await vi.waitFor(() => expect(getThread(id, thread)?.chat.status).toBe("idle"));
    await useApp.getState().sendSideChatQueuedNow(0, id, thread, row);
    expect(spy).toHaveBeenCalledTimes(1);
    const confirm = window.confirm;
    try {
      window.confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
      useApp.getState().closeSideChatThread(thread, id);
      expect(getThread(id, thread)?.queuedPrompts).toEqual(["implement"]);
      expect(isEditingQueuedItem(processId, [row])).toBe(true);
      useApp.getState().closeSideChatThread(thread, id);
      expect(getThread(id, thread)).toBeUndefined();
      expect(isEditingQueuedItem(processId, [row])).toBe(false);
    } finally {
      window.confirm = confirm;
    }
  });

  it("keeps remaining queued messages after manual stop and sends them when clicking -> while idle", async () => {
    const mainId = makeTab("claude");
    const threadId = useApp.getState().createSideChatThread(mainId)!;
    const { processId, sendSpy } = stubIdleRunningSideClaude(mainId, threadId);
    vi.spyOn(mock, "interrupt").mockResolvedValue("req-1");

    useApp.getState().setSideChatDraft("first", mainId, threadId);
    await useApp.getState().sendSideChat(undefined, mainId, threadId);
    useApp.getState().setSideChatDraft("stay queued after stop", mainId, threadId);
    await useApp.getState().sendSideChat(undefined, mainId, threadId);

    await useApp.getState().stopSideChat(mainId, threadId);
    emitEvent(processId, {
      kind: "cli",
      value: {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        duration_ms: 50,
        terminal_reason: "aborted_streaming",
      },
    });

    await vi.waitFor(() => expect(getThread(mainId, threadId)?.chat.status).toBe("idle"));
    expect(getThread(mainId, threadId)?.queuedPrompts).toEqual(["stay queued after stop"]);
    expect(sendSpy).toHaveBeenCalledTimes(1);

    // Manually trigger -> while idle
    await useApp.getState().sendSideChatQueuedNow(0, mainId, threadId);
    expect(sendSpy).toHaveBeenCalledTimes(2);
    expect(sendSpy).toHaveBeenLastCalledWith(processId, "stay queued after stop", []);
    expect(getThread(mainId, threadId)?.queuedPrompts).toEqual([]);
  });

  it.each(["codex", "antigravity", "pi", "kimi"] as const)(
    "steers running %s side chat via acpSteer with optimistic inlineReply and rolls back on failure",
    async (harness) => {
      const mainId = makeTab(harness);
      const threadId = useApp.getState().createSideChatThread(mainId)!;
      const { processId, promptSpy, steerSpy } = stubRunningSideAcp(mainId, threadId);

      useApp.getState().setSideChatDraft("first turn", mainId, threadId);
      await useApp.getState().sendSideChat(undefined, mainId, threadId);
      await vi.waitFor(() => expect(promptSpy).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(getThread(mainId, threadId)?.acpReady).toBe(true));

      const img = makeImageAttachment("steer-img", "QUFB", "steer.png");
      useApp.getState().setSideChatDraft("focus on tests", mainId, threadId);
      useApp.getState().addSideChatAttachments([img], mainId, threadId);
      await useApp.getState().sendSideChat(undefined, mainId, threadId);
      expect(getThread(mainId, threadId)?.queuedPrompts).toEqual(["focus on tests"]);

      // Steer succeeds
      await useApp.getState().sendSideChatQueuedNow(0, mainId, threadId);
      expect(steerSpy).toHaveBeenCalledWith(processId, "focus on tests", [
        { mediaType: "image/png", data: "QUFB" },
      ]);
      const t = getThread(mainId, threadId)!;
      expect(t.queuedPrompts).toEqual([]);
      expect(t.chat.items.at(-1)).toMatchObject({
        kind: "user",
        text: "focus on tests",
        inlineReply: true,
      });

      // Steer rejection rolls back optimistic bubble and restores item to front of queue
      steerSpy.mockRejectedValueOnce(new Error("runtime refused"));
      useApp.getState().setSideChatDraft("will fail steer", mainId, threadId);
      await useApp.getState().sendSideChat(undefined, mainId, threadId);
      await useApp.getState().sendSideChatQueuedNow(0, mainId, threadId);

      const afterFail = getThread(mainId, threadId)!;
      expect(afterFail.queuedPrompts).toEqual(["will fail steer"]);
      expect(afterFail.chat.items.some((i) => i.kind === "user" && i.text === "will fail steer")).toBe(false);
    },
  );

  it("refuses ACP mid-turn steer while waiting on permission or before acpReady, keeping message queued", async () => {
    const mainId = makeTab("codex");
    const threadId = useApp.getState().createSideChatThread(mainId)!;
    const processId = sideChatProcessId(mainId, threadId);
    vi.spyOn(mock, "acpStart").mockResolvedValue(undefined);
    vi.spyOn(mock, "acpPrompt").mockResolvedValue(undefined);
    const steerSpy = vi.spyOn(mock, "acpSteer").mockResolvedValue(undefined);

    useApp.getState().setSideChatDraft("first", mainId, threadId);
    await useApp.getState().sendSideChat(undefined, mainId, threadId);
    expect(getThread(mainId, threadId)?.acpReady).toBe(false);

    // Queue while still starting (before acp_ready)
    useApp.getState().setSideChatDraft("too early", mainId, threadId);
    await useApp.getState().sendSideChat(undefined, mainId, threadId);
    await useApp.getState().sendSideChatQueuedNow(0, mainId, threadId);
    expect(steerSpy).not.toHaveBeenCalled();
    expect(getThread(mainId, threadId)?.queuedPrompts).toEqual(["too early"]);

    // Ready + pending permission -> still refuses steer
    emitEvent(processId, {
      kind: "acp_ready",
      sessionId: "codex-side-1",
      loaded: false,
      agentName: "Codex",
      agentVersion: "0.180.0",
      configOptions: [],
      supportsImages: true,
    });
    emitEvent(processId, {
      kind: "acp_permission",
      requestId: "perm-1",
      toolCall: { toolCallId: "tu-1", title: "Bash", rawInput: { command: "ls" } },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
    await vi.waitFor(() => expect(getThread(mainId, threadId)?.chat.pending).toHaveLength(1));

    await useApp.getState().sendSideChatQueuedNow(0, mainId, threadId);
    expect(steerSpy).not.toHaveBeenCalled();
    expect(getThread(mainId, threadId)?.queuedPrompts).toEqual(["too early"]);
  });

  it("supports queuing on OpenCode and external plugins while keeping steer disabled", async () => {
    const plugin = makePlugin("plugin.demo", ["session.resume", "session.fork", "chat.side", "chat.files", "chat.steer"]);
    registerPlugins([plugin]);
    useApp.setState({ plugins: [plugin] });

    for (const harness of ["opencode", "plugin.demo"] as const) {
      const mainId = makeTab(harness);
      const threadId = useApp.getState().createSideChatThread(mainId)!;
      const { processId, promptSpy, steerSpy } = stubRunningSideAcp(mainId, threadId);

      useApp.getState().setSideChatDraft("first", mainId, threadId);
      await useApp.getState().sendSideChat(undefined, mainId, threadId);
      await vi.waitFor(() => expect(getThread(mainId, threadId)?.acpReady).toBe(true));

      const fileAtt = makeFileAttachment("f1", `${useApp.getState().tabs[mainId].cwd}/a.ts`, "a.ts");
      useApp.getState().setSideChatDraft("second", mainId, threadId);
      useApp.getState().addSideChatAttachments([fileAtt], mainId, threadId);
      await useApp.getState().sendSideChat(undefined, mainId, threadId);

      // Clicking -> while running must NOT call acpSteer; item stays queued
      await useApp.getState().sendSideChatQueuedNow(0, mainId, threadId);
      expect(steerSpy).not.toHaveBeenCalled();
      expect(getThread(mainId, threadId)?.queuedPrompts).toEqual(["second"]);

      // Turn finishes -> queued item auto-sends via acpPrompt
      emitEvent(processId, { kind: "acp_turn_end", stopReason: "end_turn", usage: null });
      await vi.waitFor(() => expect(promptSpy).toHaveBeenCalledTimes(2));
      expect(promptSpy).toHaveBeenLastCalledWith(processId, "@a.ts\n\nsecond", []);
    }
  });

  it("keeps /btw from main composer isolated from side threads that hold queued prompts", async () => {
    const mainId = makeTab("claude");
    const firstThreadId = useApp.getState().createSideChatThread(mainId)!;
    const { processId } = stubIdleRunningSideClaude(mainId, firstThreadId);
    vi.spyOn(mock, "interrupt").mockResolvedValue("req-2");

    useApp.getState().setSideChatDraft("turn 1", mainId, firstThreadId);
    await useApp.getState().sendSideChat(undefined, mainId, firstThreadId);
    useApp.getState().setSideChatDraft("queued on thread 1", mainId, firstThreadId);
    await useApp.getState().sendSideChat(undefined, mainId, firstThreadId);
    await useApp.getState().stopSideChat(mainId, firstThreadId);
    emitEvent(processId, {
      kind: "cli",
      value: { type: "result", subtype: "error_during_execution", is_error: true, duration_ms: 10 },
    });
    await vi.waitFor(() => expect(getThread(mainId, firstThreadId)?.chat.status).toBe("idle"));

    // /btw from main composer should open a new thread instead of reusing firstThreadId
    useApp.getState().setDraft("/btw parallel question");
    await useApp.getState().send();

    const panel = useApp.getState().sideChats[mainId];
    expect(panel.activeId).not.toBe(firstThreadId);
    expect(getThread(mainId, firstThreadId)?.queuedPrompts).toEqual(["queued on thread 1"]);
  });
});
