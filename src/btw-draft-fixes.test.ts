import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "./bridge/mock";
import type { Bridge, SessionEventPayload } from "./bridge/types";
import type { AttachmentItem, DraftSegment } from "./chat/composer-model";
import { useApp } from "./app-store";
import { buildSideChatMediaItems, SideChatUserItem } from "./ui/SideChatPane";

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
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.restoreAllMocks();
  useApp.setState({
    guardEnabled: false,
    switchingGuard: false,
    localClaudeBin: "/example/claude",
    toast: null,
    harnessStatuses: {
      claude: { id: "claude", label: "Claude", installed: true, binPath: "/example/claude", version: "1.0.0" },
      codex: { id: "codex", label: "Codex", installed: true, binPath: "/example/codex", version: "1.0.0" },
      antigravity: { id: "antigravity", label: "Antigravity", installed: true, binPath: "/example/agy", version: "1.0.0" },
    },
  });
});

function emitEvent(tabId: string, event: SessionEventPayload["event"]) {
  for (const listener of listeners) {
    listener({ tabId, event });
  }
}

let tabSeq = 0;

function nextCwd(prefix = "/path/to/workspace"): string {
  tabSeq += 1;
  return `${prefix}-${tabSeq}`;
}

function makeClaudeTab(cwd = nextCwd()): string {
  useApp.setState({ activeTabId: null });
  useApp.getState().setHarness("claude");
  useApp.getState().newChat(cwd);
  const id = useApp.getState().activeTabId!;
  useApp.setState((s) => ({
    tabs: { ...s.tabs, [id]: { ...s.tabs[id], harness: "claude" } },
  }));
  return id;
}

function makeAcpTab(harness: "antigravity" | "codex", cwd = nextCwd()): string {
  useApp.setState({ activeTabId: null });
  useApp.getState().setHarness(harness);
  useApp.getState().newChat(cwd);
  const id = useApp.getState().activeTabId!;
  useApp.setState((s) => ({
    tabs: { ...s.tabs, [id]: { ...s.tabs[id], harness } },
  }));
  return id;
}

function makeImageAttachment(id = "img-1", data = "iVBORw0KGgo="): AttachmentItem {
  return {
    id,
    kind: "image",
    index: 1,
    name: "shot.png",
    mediaType: "image/png",
    data,
  };
}

function makeFileAttachment(id = "file-1", path = "/path/to/workspace/src/demo.ts"): AttachmentItem {
  return {
    id,
    kind: "code",
    index: 1,
    name: "demo.ts",
    path,
  };
}

describe("Bug #4: /btw never drops messages when busy, unavailable, or failing startup", () => {
  it.each(["running", "starting"] as const)(
    "creates a fresh idle thread when active side chat is %s and sends /btw there",
    async (busyStatus) => {
      const mainId = makeClaudeTab();
      useApp.getState().openSideChat(mainId);
      const busyThreadId = useApp.getState().sideChats[mainId].activeId;

      useApp.setState((s) => ({
        sideChats: {
          ...s.sideChats,
          [mainId]: {
            ...s.sideChats[mainId],
            threads: s.sideChats[mainId].threads.map((t) =>
              t.id === busyThreadId
                ? { ...t, chat: { ...t.chat, status: busyStatus } }
                : t,
            ),
          },
        },
      }));

      let capturedTabId = "";
      const startSpy = vi.spyOn(mock, "startSession").mockImplementationOnce(async (args) => {
        capturedTabId = args.tabId;
        queueMicrotask(() => emitEvent(args.tabId, { kind: "init", response: { models: [] } }));
      });
      const sendSpy = vi.spyOn(mock, "sendUserMessage").mockResolvedValueOnce(undefined);

      useApp.getState().setDraft("/btw follow-up question");
      await useApp.getState().send();

      const panel = useApp.getState().sideChats[mainId];
      expect(panel.threads).toHaveLength(2);
      expect(panel.activeId).not.toBe(busyThreadId);
      expect(capturedTabId).toBe(`btw:${mainId}:${panel.activeId}`);
      expect(sendSpy).toHaveBeenCalledWith(capturedTabId, "follow-up question", []);
      expect(panel.threads.find((t) => t.id === busyThreadId)?.chat.status).toBe(busyStatus);
      expect(panel.threads.find((t) => t.id === panel.activeId)?.chat.items[0]).toMatchObject({
        kind: "user",
        text: "follow-up question",
      });
      expect(useApp.getState().tabs[mainId].draft).toBe("");
      startSpy.mockRestore();
      sendSpy.mockRestore();
    },
  );

  it("reuses an existing empty idle same-harness thread when active side chat is busy or mismatched", async () => {
    const mainId = makeClaudeTab();
    useApp.getState().openSideChat(mainId);
    const busyThreadId = useApp.getState().sideChats[mainId].activeId;
    const idleThreadId = useApp.getState().createSideChatThread(mainId)!;

    useApp.setState((s) => ({
      sideChats: {
        ...s.sideChats,
        [mainId]: {
          ...s.sideChats[mainId],
          activeId: busyThreadId,
          threads: s.sideChats[mainId].threads.map((t) =>
            t.id === busyThreadId
              ? { ...t, chat: { ...t.chat, harness: "codex", status: "idle" } }
              : t,
          ),
        },
      },
      rightPanels: {
        ...s.rightPanels,
        [mainId]: {
          ...s.rightPanels[mainId],
          activeId: s.rightPanels[mainId].tabs.find((rt) => rt.threadId === busyThreadId)!.id,
        },
      },
    }));

    const startSpy = vi.spyOn(mock, "startSession").mockImplementationOnce(async (args) => {
      queueMicrotask(() => emitEvent(args.tabId, { kind: "init", response: { models: [] } }));
    });
    const sendSpy = vi.spyOn(mock, "sendUserMessage").mockResolvedValueOnce(undefined);

    useApp.getState().setDraft("/btw reuse empty");
    await useApp.getState().send();

    const panel = useApp.getState().sideChats[mainId];
    expect(panel.threads).toHaveLength(2);
    expect(panel.activeId).toBe(idleThreadId);
    expect(sendSpy).toHaveBeenCalledWith(`btw:${mainId}:${idleThreadId}`, "reuse empty", []);
    startSpy.mockRestore();
    sendSpy.mockRestore();
  });

  it("hands off text and quote /btw to side chat draft when cannot launch, without clobbering existing side drafts", async () => {
    const mainId = makeClaudeTab();
    useApp.getState().openSideChat(mainId);
    const existingThreadId = useApp.getState().sideChats[mainId].activeId;
    useApp.getState().setSideChatDraft("existing side draft", mainId, existingThreadId);

    useApp.setState({ guardEnabled: false, localClaudeBin: null });

    const segments: DraftSegment[] = [
      { type: "text", text: "/btw " },
      { type: "quote", id: "q1", text: "quoted snippet" },
      { type: "text", text: " why does this happen?" },
    ];
    useApp.getState().setDraftSegments(segments);
    await useApp.getState().send();

    const panel = useApp.getState().sideChats[mainId];
    expect(panel.threads).toHaveLength(2);
    expect(panel.threads.find((t) => t.id === existingThreadId)?.draft).toBe("existing side draft");
    const newThread = panel.threads.find((t) => t.id === panel.activeId)!;
    expect(newThread.draft).toBe("why does this happen?");
    expect(newThread.quotes).toEqual([{ id: "q1", text: "quoted snippet" }]);
    expect(useApp.getState().tabs[mainId].draft).toBe("");
    expect(useApp.getState().tabs[mainId].segments).toEqual([]);
  });

  it("keeps rich /btw with attachments in main composer with toast when cannot launch", async () => {
    const mainId = makeClaudeTab();
    const img = makeImageAttachment();
    useApp.setState((s) => ({
      guardEnabled: false,
      localClaudeBin: null,
      tabs: {
        ...s.tabs,
        [mainId]: {
          ...s.tabs[mainId],
          draft: "/btw inspect this",
          segments: [{ type: "text", text: "/btw inspect this" }],
          attachments: [img],
          images: [{ id: img.id, mediaType: img.mediaType!, data: img.data! }],
        },
      },
    }));

    await useApp.getState().send();

    const tab = useApp.getState().tabs[mainId];
    expect(tab.draft).toBe("/btw inspect this");
    expect(tab.attachments).toHaveLength(1);
    expect(tab.images).toHaveLength(1);
    expect(useApp.getState().toast?.level).toBe("warn");
  });

  it("rejects nested ACP slash command in /btw without clearing main draft", async () => {
    const mainId = makeAcpTab("antigravity");
    useApp.getState().setDraft("/btw /compact");
    await useApp.getState().send();

    expect(useApp.getState().tabs[mainId].draft).toBe("/btw /compact");
    expect(useApp.getState().toast).toMatchObject({
      text: "请使用 Helm 界面操作此功能",
      level: "warn",
    });
  });

  it("restores failed /btw prompt on startup error only when side chat draft is still empty", async () => {
    const mainId = makeClaudeTab();
    const startSpy = vi.spyOn(mock, "startSession").mockRejectedValueOnce(new Error("boom"));

    useApp.getState().setDraft("/btw lost?");
    await useApp.getState().send();

    const panel = useApp.getState().sideChats[mainId];
    const activeThread = panel.threads.find((t) => t.id === panel.activeId)!;
    expect(activeThread.draft).toBe("lost?");
    startSpy.mockRestore();

    // Now simulate user typing a newer draft while startup is in flight
    let rejectStart!: (err: Error) => void;
    const deferredSpy = vi.spyOn(mock, "startSession").mockImplementationOnce(
      () => new Promise((_, reject) => { rejectStart = reject; }),
    );
    useApp.getState().setSideChatDraft("", mainId, activeThread.id);
    useApp.getState().setDraft("/btw old prompt");
    const pending = useApp.getState().send();
    await vi.waitFor(() => expect(deferredSpy).toHaveBeenCalledTimes(1));

    useApp.getState().setSideChatDraft("newer draft typed during start", mainId, activeThread.id);
    rejectStart(new Error("boom again"));
    await pending;

    const after = useApp.getState().sideChats[mainId].threads.find((t) => t.id === activeThread.id)!;
    expect(after.draft).toBe("newer draft typed during start");
    deferredSpy.mockRestore();
  });

  it("restores failed /btw prompt when Claude CLI exits before init (initOutcome === 'exited')", async () => {
    const mainId = makeClaudeTab();
    const startSpy = vi.spyOn(mock, "startSession").mockImplementationOnce(async (args) => {
      queueMicrotask(() => emitEvent(args.tabId, { kind: "exit", code: 1 }));
    });

    useApp.getState().setDraft("/btw exited before init");
    await useApp.getState().send();

    const panel = useApp.getState().sideChats[mainId];
    const activeThread = panel.threads.find((t) => t.id === panel.activeId)!;
    expect(activeThread.draft).toBe("exited before init");
    startSpy.mockRestore();
  });

  it("restores failed /btw prompt on live setModel failure only if draft is empty", async () => {
    const mainId = makeClaudeTab();
    useApp.getState().openSideChat(mainId);
    const threadId = useApp.getState().sideChats[mainId].activeId;
    useApp.setState((s) => ({
      sideChats: {
        ...s.sideChats,
        [mainId]: {
          ...s.sideChats[mainId],
          threads: s.sideChats[mainId].threads.map((t) =>
            t.id === threadId ? { ...t, live: true, startToken: 1, appliedModel: "old-model", model: "new-model" } : t,
          ),
        },
      },
    }));

    const setModelSpy = vi.spyOn(mock, "setModel").mockRejectedValueOnce(new Error("model switch failed"));
    useApp.getState().setDraft("/btw after switch fail");
    await useApp.getState().send();

    expect(useApp.getState().sideChats[mainId].threads.find((t) => t.id === threadId)?.draft).toBe("after switch fail");
    setModelSpy.mockRestore();
  });
});

describe("Bug #5: /btw preserves images, attachments, @file mentions, and quotes", () => {
  it("sends text + image + @file mention + quote chip over Claude sendUserMessage and clears main composer", async () => {
    const mainId = makeClaudeTab("/path/to/workspace");
    const img = makeImageAttachment("img-1", "AAA=");
    const file = makeFileAttachment("file-1", "/path/to/workspace/src/demo.ts");
    const segments: DraftSegment[] = [
      { type: "text", text: "/btw " },
      { type: "quote", id: "q1", text: "const x = 1;" },
      { type: "text", text: " check " },
      { type: "mention", attachmentId: file.id, label: file.name, path: file.path, kind: "code" },
    ];

    useApp.setState((s) => ({
      tabs: {
        ...s.tabs,
        [mainId]: {
          ...s.tabs[mainId],
          draft: "/btw > const x = 1;\n\ncheck @demo.ts",
          segments,
          attachments: [img, file],
          images: [{ id: img.id, mediaType: "image/png", data: "AAA=" }],
        },
      },
    }));

    const startSpy = vi.spyOn(mock, "startSession").mockImplementationOnce(async (args) => {
      queueMicrotask(() => emitEvent(args.tabId, { kind: "init", response: { models: [] } }));
    });
    const sendSpy = vi.spyOn(mock, "sendUserMessage").mockResolvedValueOnce(undefined);

    await useApp.getState().send();

    const mainTab = useApp.getState().tabs[mainId];
    expect(mainTab.draft).toBe("");
    expect(mainTab.segments).toEqual([]);
    expect(mainTab.attachments).toEqual([]);
    expect(mainTab.images).toEqual([]);

    const panel = useApp.getState().sideChats[mainId];
    const thread = panel.threads.find((t) => t.id === panel.activeId)!;
    const expectedTabId = `btw:${mainId}:${thread.id}`;
    expect(sendSpy).toHaveBeenCalledWith(
      expectedTabId,
      "> const x = 1;\n\ncheck @src/demo.ts",
      [{ mediaType: "image/png", data: "AAA=" }],
    );

    const userItem = thread.chat.items.find((item) => item.kind === "user");
    expect(userItem).toMatchObject({
      kind: "user",
      text: "> const x = 1;\n\ncheck @demo.ts",
      images: [{ id: "img-1", mediaType: "image/png", data: "AAA=" }],
      attachments: [img, file],
      segments: [
        { type: "quote", id: "q1", text: "const x = 1;" },
        { type: "text", text: " check " },
        { type: "mention", attachmentId: file.id, label: file.name, path: file.path, kind: "code" },
      ],
    });
    startSpy.mockRestore();
    sendSpy.mockRestore();
  });

  it("supports image-only /btw on both Claude and ACP harnesses and renders images visibly in SideChatView", async () => {
    const img = makeImageAttachment("img-only", "BBB=");

    // Claude image-only
    const claudeId = makeClaudeTab();
    useApp.setState((s) => ({
      tabs: {
        ...s.tabs,
        [claudeId]: {
          ...s.tabs[claudeId],
          draft: "/btw",
          segments: [{ type: "text", text: "/btw" }],
          attachments: [img],
          images: [{ id: img.id, mediaType: "image/png", data: "BBB=" }],
        },
      },
    }));
    const startSpy = vi.spyOn(mock, "startSession").mockImplementationOnce(async (args) => {
      queueMicrotask(() => emitEvent(args.tabId, { kind: "init", response: { models: [] } }));
    });
    const sendSpy = vi.spyOn(mock, "sendUserMessage").mockResolvedValueOnce(undefined);

    await useApp.getState().send();

    expect(useApp.getState().tabs[claudeId].attachments).toEqual([]);
    expect(useApp.getState().tabs[claudeId].images).toEqual([]);
    const claudePanel = useApp.getState().sideChats[claudeId];
    const claudeThread = claudePanel.threads.find((t) => t.id === claudePanel.activeId)!;
    expect(sendSpy).toHaveBeenCalledWith(
      `btw:${claudeId}:${claudeThread.id}`,
      "",
      [{ mediaType: "image/png", data: "BBB=" }],
    );
    expect(claudeThread.title).toBe("[1 张图片]");
    const claudeUserItem = claudeThread.chat.items.find((i) => i.kind === "user")!;
    expect(claudeUserItem).toMatchObject({
      kind: "user",
      text: "",
      images: [{ id: "img-only", mediaType: "image/png", data: "BBB=" }],
      attachments: [img],
    });

    const markup = renderToStaticMarkup(
      React.createElement(SideChatUserItem, { item: claudeUserItem as Extract<typeof claudeUserItem, { kind: "user" }> }),
    );
    expect(markup).toContain("data:image/png;base64,BBB=");
    expect(markup).not.toContain("bg-user-bubble");
    startSpy.mockRestore();
    sendSpy.mockRestore();

    // ACP image-only
    const acpId = makeAcpTab("antigravity");
    useApp.setState((s) => ({
      tabs: {
        ...s.tabs,
        [acpId]: {
          ...s.tabs[acpId],
          draft: "/btw",
          segments: [{ type: "text", text: "/btw" }],
          attachments: [img],
          images: [{ id: img.id, mediaType: "image/png", data: "BBB=" }],
          chat: {
            ...s.tabs[acpId].chat,
            acp: { configOptions: [], commands: [], supportsImages: true },
          },
        },
      },
    }));
    const acpForkSpy = vi.spyOn(mock, "acpForkSession").mockResolvedValueOnce("fork-img-only");
    const acpStartSpy = vi.spyOn(mock, "acpStart").mockResolvedValueOnce(undefined);
    const acpPromptSpy = vi.spyOn(mock, "acpPrompt").mockResolvedValueOnce(undefined);

    await useApp.getState().send();

    const acpPanel = useApp.getState().sideChats[acpId];
    const acpThread = acpPanel.threads.find((t) => t.id === acpPanel.activeId)!;
    expect(acpPromptSpy).toHaveBeenCalledWith(
      `btw:${acpId}:${acpThread.id}`,
      "",
      [{ mediaType: "image/png", data: "BBB=" }],
    );
    acpForkSpy.mockRestore();
    acpStartSpy.mockRestore();
    acpPromptSpy.mockRestore();
  });

  it("blocks /btw with image on harness rejecting images without clearing main composer", async () => {
    const acpId = makeAcpTab("antigravity");
    const img = makeImageAttachment("img-blocked", "CCC=");
    useApp.setState((s) => ({
      tabs: {
        ...s.tabs,
        [acpId]: {
          ...s.tabs[acpId],
          draft: "/btw look",
          segments: [{ type: "text", text: "/btw look" }],
          attachments: [img],
          images: [{ id: img.id, mediaType: "image/png", data: "CCC=" }],
          chat: {
            ...s.tabs[acpId].chat,
            acp: { configOptions: [], commands: [], supportsImages: false },
          },
        },
      },
    }));

    const acpPromptSpy = vi.spyOn(mock, "acpPrompt");
    await useApp.getState().send();

    expect(acpPromptSpy).not.toHaveBeenCalled();
    expect(useApp.getState().tabs[acpId].draft).toBe("/btw look");
    expect(useApp.getState().tabs[acpId].attachments).toEqual([img]);
    expect(useApp.getState().tabs[acpId].images).toHaveLength(1);
    expect(useApp.getState().toast).toMatchObject({
      text: "此运行环境不支持图片",
      level: "warn",
    });
    acpPromptSpy.mockRestore();
  });
});

describe("Bug #6: startup failure never overwrites a new draft typed during startup", () => {
  it("preserves new draft in main chat when startSession fails, and restores prevDraft when empty", async () => {
    const mainId = makeClaudeTab();

    // Case 1: composer stays empty -> restores prevDraft & attachments
    const file = makeFileAttachment("att-main", "/path/to/workspace/src/a.ts");
    useApp.setState((s) => ({
      tabs: {
        ...s.tabs,
        [mainId]: {
          ...s.tabs[mainId],
          draft: "original prompt",
          segments: [{ type: "text", text: "original prompt" }],
          attachments: [file],
        },
      },
    }));
    const failSpy1 = vi.spyOn(mock, "startSession").mockRejectedValueOnce(new Error("fail 1"));
    await useApp.getState().send();
    expect(useApp.getState().tabs[mainId].draft).toBe("original prompt");
    expect(useApp.getState().tabs[mainId].attachments).toEqual([file]);
    expect(useApp.getState().tabs[mainId].startingPrompt).toBeNull();
    failSpy1.mockRestore();

    // Case 2: user types a new draft during startup -> new draft is preserved
    let rejectStart!: (err: Error) => void;
    const failSpy2 = vi.spyOn(mock, "startSession").mockImplementationOnce(
      () => new Promise((_, reject) => { rejectStart = reject; }),
    );
    const pending = useApp.getState().send();
    await vi.waitFor(() => expect(failSpy2).toHaveBeenCalledTimes(1));

    useApp.getState().setDraft("brand new draft");
    rejectStart(new Error("fail 2"));
    await pending;

    const after = useApp.getState().tabs[mainId];
    expect(after.draft).toBe("brand new draft");
    expect(after.segments).toEqual([{ type: "text", text: "brand new draft" }]);
    expect(after.attachments).toEqual([]);
    expect(after.startingPrompt).toBeNull();
    failSpy2.mockRestore();
  });

  it("preserves new draft and quotes in side chat sendSideChat when startup fails, and restores when empty", async () => {
    const mainId = makeClaudeTab();
    useApp.getState().openSideChat(mainId);
    const threadId = useApp.getState().sideChats[mainId].activeId;

    // Case 1: empty during failure -> restores prevDraft & prevQuotes
    useApp.setState((s) => ({
      sideChats: {
        ...s.sideChats,
        [mainId]: {
          ...s.sideChats[mainId],
          threads: s.sideChats[mainId].threads.map((t) =>
            t.id === threadId
              ? { ...t, draft: "side original", quotes: [{ id: "sq1", text: "quote 1" }] }
              : t,
          ),
        },
      },
    }));
    const failSpy1 = vi.spyOn(mock, "startSession").mockRejectedValueOnce(new Error("side fail 1"));
    await useApp.getState().sendSideChat(undefined, mainId, threadId);
    const afterRestore = useApp.getState().sideChats[mainId].threads.find((t) => t.id === threadId)!;
    expect(afterRestore.draft).toBe("side original");
    expect(afterRestore.quotes).toEqual([{ id: "sq1", text: "quote 1" }]);
    failSpy1.mockRestore();

    // Case 2: user types a new draft while starting -> preserves new draft and does not restore old quotes
    let rejectStart!: (err: Error) => void;
    const failSpy2 = vi.spyOn(mock, "startSession").mockImplementationOnce(
      () => new Promise((_, reject) => { rejectStart = reject; }),
    );
    const pending = useApp.getState().sendSideChat(undefined, mainId, threadId);
    await vi.waitFor(() => expect(failSpy2).toHaveBeenCalledTimes(1));

    useApp.getState().setSideChatDraft("typed while starting", mainId, threadId);
    rejectStart(new Error("side fail 2"));
    await pending;

    const afterNew = useApp.getState().sideChats[mainId].threads.find((t) => t.id === threadId)!;
    expect(afterNew.draft).toBe("typed while starting");
    expect(afterNew.quotes).toEqual([]);
    failSpy2.mockRestore();

    // Case 3: initOutcome === "exited" while user typed a newer draft -> preserves newer draft
    let capturedTabId = "";
    const failSpy3 = vi.spyOn(mock, "startSession").mockImplementationOnce(async (args) => {
      capturedTabId = args.tabId;
    });
    useApp.getState().setSideChatDraft("will exit", mainId, threadId);
    const exitedPending = useApp.getState().sendSideChat(undefined, mainId, threadId);
    await vi.waitFor(() => expect(failSpy3).toHaveBeenCalledTimes(1));
    useApp.getState().setSideChatDraft("kept after exit", mainId, threadId);
    emitEvent(capturedTabId, { kind: "exit", code: 1 });
    await exitedPending;
    expect(useApp.getState().sideChats[mainId].threads.find((t) => t.id === threadId)?.draft).toBe("kept after exit");
    failSpy3.mockRestore();
  });

  it("handles file-only /btw, ACP acpStart failure restore, and renders attachment pill + quote/mention chips in SideChatView", async () => {
    // Unmentioned file-only /btw on Claude
    const claudeId = makeClaudeTab("/path/to/workspace");
    const file = makeFileAttachment("file-only", "/path/to/workspace/src/only.ts");
    useApp.setState((s) => ({
      tabs: {
        ...s.tabs,
        [claudeId]: {
          ...s.tabs[claudeId],
          draft: "/btw",
          segments: [{ type: "text", text: "/btw" }],
          attachments: [file],
        },
      },
    }));
    const startSpy = vi.spyOn(mock, "startSession").mockImplementationOnce(async (args) => {
      queueMicrotask(() => emitEvent(args.tabId, { kind: "init", response: { models: [] } }));
    });
    const sendSpy = vi.spyOn(mock, "sendUserMessage").mockResolvedValueOnce(undefined);
    await useApp.getState().send();

    const claudePanel = useApp.getState().sideChats[claudeId];
    const claudeThread = claudePanel.threads.find((t) => t.id === claudePanel.activeId)!;
    expect(sendSpy).toHaveBeenCalledWith(`btw:${claudeId}:${claudeThread.id}`, "@src/only.ts", []);
    expect(useApp.getState().tabs[claudeId].attachments).toEqual([]);
    const fileOnlyUserItem = claudeThread.chat.items.find((i) => i.kind === "user")!;
    const markup = renderToStaticMarkup(
      React.createElement(SideChatUserItem, { item: fileOnlyUserItem as Extract<typeof fileOnlyUserItem, { kind: "user" }> }),
    );
    expect(markup).toContain("only.ts");
    expect(markup).not.toContain("bg-user-bubble");
    startSpy.mockRestore();
    sendSpy.mockRestore();

    // ACP acpStart failure restores /btw prompt
    const acpId = makeAcpTab("antigravity");
    const acpStartFail = vi.spyOn(mock, "acpStart").mockRejectedValueOnce(new Error("acp boom"));
    useApp.getState().setDraft("/btw acp restore me");
    await useApp.getState().send();
    const acpPanel = useApp.getState().sideChats[acpId];
    const acpThread = acpPanel.threads.find((t) => t.id === acpPanel.activeId)!;
    expect(acpThread.draft).toBe("acp restore me");
    acpStartFail.mockRestore();

    // SideChatUserItem renders quote chip + mention chip + image thumbnail + file pill together
    const img = makeImageAttachment("img-mix", "DDD=");
    const mixedMarkup = renderToStaticMarkup(
      React.createElement(SideChatUserItem, {
        item: {
          kind: "user",
          id: "u-mix",
          text: "> ref\n\ncheck @only.ts",
          images: [{ id: img.id, mediaType: "image/png", data: "DDD=" }],
          attachments: [img, file],
          segments: [
            { type: "quote", id: "q-mix", text: "ref" },
            { type: "text", text: " check " },
            { type: "mention", attachmentId: file.id, label: file.name, path: file.path, kind: "code" },
          ],
        },
      }),
    );
    expect(mixedMarkup).toContain("data:image/png;base64,DDD=");
    expect(mixedMarkup).toContain("quote-chip");
    expect(mixedMarkup).toContain("mention-chip");
    expect(mixedMarkup).toContain("only.ts");
  });

  it("handles /btw immediately followed by quote or mention chip without intervening space", async () => {
    const mainId = makeClaudeTab(nextCwd("/path/to/workspace-nospace"));
    const file = makeFileAttachment("file-ns", "/path/to/workspace-nospace-1/src/ns.ts");
    const segments: DraftSegment[] = [
      { type: "text", text: "/btw" },
      { type: "quote", id: "q-ns", text: "inline quote" },
      { type: "text", text: " " },
      { type: "mention", attachmentId: file.id, label: file.name, path: file.path, kind: "code" },
    ];
    useApp.setState((s) => ({
      tabs: {
        ...s.tabs,
        [mainId]: {
          ...s.tabs[mainId],
          cwd: "/path/to/workspace-nospace-1",
          draft: "/btw\n\n> inline quote\n\n@ns.ts",
          segments,
          attachments: [file],
        },
      },
    }));

    const startSpy = vi.spyOn(mock, "startSession").mockImplementationOnce(async (args) => {
      queueMicrotask(() => emitEvent(args.tabId, { kind: "init", response: { models: [] } }));
    });
    const sendSpy = vi.spyOn(mock, "sendUserMessage").mockResolvedValueOnce(undefined);

    await useApp.getState().send();

    const panel = useApp.getState().sideChats[mainId];
    const thread = panel.threads.find((t) => t.id === panel.activeId)!;
    expect(sendSpy).toHaveBeenCalledWith(
      `btw:${mainId}:${thread.id}`,
      "> inline quote\n\n@src/ns.ts",
      [],
    );
    expect(useApp.getState().tabs[mainId].draft).toBe("");
    expect(useApp.getState().tabs[mainId].attachments).toEqual([]);
    startSpy.mockRestore();
    sendSpy.mockRestore();
  });

  it("restores rich /btw to main composer on startup failure when empty, preserves newer main draft, and restores structured quotes on text+quote failure", async () => {
    // 1. Image-only /btw startup failure while main composer is still empty -> restores image back to main tab
    const mainId1 = makeClaudeTab();
    const img = makeImageAttachment("img-restore", "EEE=");
    useApp.setState((s) => ({
      tabs: {
        ...s.tabs,
        [mainId1]: {
          ...s.tabs[mainId1],
          draft: "/btw",
          segments: [{ type: "text", text: "/btw" }],
          attachments: [img],
          images: [{ id: img.id, mediaType: "image/png", data: "EEE=" }],
        },
      },
    }));
    const failSpy1 = vi.spyOn(mock, "startSession").mockRejectedValueOnce(new Error("boom-img"));
    await useApp.getState().send();

    const restoredMain1 = useApp.getState().tabs[mainId1];
    expect(restoredMain1.draft).toBe("/btw");
    expect(restoredMain1.attachments).toEqual([img]);
    expect(restoredMain1.images).toEqual([{ id: img.id, mediaType: "image/png", data: "EEE=" }]);
    failSpy1.mockRestore();

    // 2. Text+image /btw startup failure while user typed newer main draft -> preserves newer main draft & falls back text to side draft
    const mainId2 = makeClaudeTab();
    useApp.setState((s) => ({
      tabs: {
        ...s.tabs,
        [mainId2]: {
          ...s.tabs[mainId2],
          draft: "/btw check shot",
          segments: [{ type: "text", text: "/btw check shot" }],
          attachments: [img],
          images: [{ id: img.id, mediaType: "image/png", data: "EEE=" }],
        },
      },
    }));
    let rejectStart!: (err: Error) => void;
    const failSpy2 = vi.spyOn(mock, "startSession").mockImplementationOnce(
      () => new Promise((_, reject) => { rejectStart = reject; }),
    );
    const pending2 = useApp.getState().send();
    await vi.waitFor(() => expect(failSpy2).toHaveBeenCalledTimes(1));

    useApp.getState().setDraft("new main draft");
    rejectStart(new Error("boom-img-2"));
    await pending2;

    expect(useApp.getState().tabs[mainId2].draft).toBe("new main draft");
    expect(useApp.getState().tabs[mainId2].attachments).toEqual([]);
    const panel2 = useApp.getState().sideChats[mainId2];
    expect(panel2.threads.find((t) => t.id === panel2.activeId)?.draft).toBe("check shot");
    failSpy2.mockRestore();

    // 3. Text+quote-only /btw startup failure -> restores structured quotes + draft into side chat thread
    const mainId3 = makeClaudeTab();
    useApp.setState((s) => ({
      tabs: {
        ...s.tabs,
        [mainId3]: {
          ...s.tabs[mainId3],
          draft: "/btw > quoted line\n\nwhy?",
          segments: [
            { type: "text", text: "/btw " },
            { type: "quote", id: "q-fail", text: "quoted line" },
            { type: "text", text: " why?" },
          ],
        },
      },
    }));
    const failSpy3 = vi.spyOn(mock, "startSession").mockRejectedValueOnce(new Error("boom-quote"));
    await useApp.getState().send();

    const panel3 = useApp.getState().sideChats[mainId3];
    const thread3 = panel3.threads.find((t) => t.id === panel3.activeId)!;
    expect(thread3.draft).toBe("why?");
    expect(thread3.quotes).toEqual([{ id: "q-fail", text: "quoted line" }]);
    failSpy3.mockRestore();
  });

  it("merges matching attachment metadata into SideChatUserItem image lightbox items", () => {
    const img: AttachmentItem = {
      id: "img-meta",
      kind: "image",
      index: 1,
      name: "diagram.png",
      path: "/path/to/workspace/docs/diagram.png",
      size: 2048,
      mediaType: "image/png",
      data: "FFF=",
      previewUrl: "helm-media://img-meta",
    };
    const item = {
      kind: "user" as const,
      id: "u-meta",
      text: "",
      images: [{ id: img.id, mediaType: "image/png", data: "FFF=" }],
      attachments: [img],
    };
    expect(buildSideChatMediaItems(item)).toEqual([
      {
        id: "img-meta",
        kind: "image",
        label: "图片 1",
        index: 1,
        mediaType: "image/png",
        data: "FFF=",
        name: "diagram.png",
        path: "/path/to/workspace/docs/diagram.png",
        size: 2048,
        previewUrl: "helm-media://img-meta",
      },
    ]);
    const markup = renderToStaticMarkup(
      React.createElement(SideChatUserItem, {
        cwd: "/path/to/workspace",
        item,
      }),
    );
    expect(markup).toContain("data:image/png;base64,FFF=");
    expect(markup).not.toContain("bg-user-bubble");
  });
});
