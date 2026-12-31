import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "./bridge/mock";
import type { Bridge, PluginInfo, SessionEventPayload } from "./bridge/types";
import type { AttachmentItem } from "./chat/composer-model";
import { registerPlugins, type HarnessId } from "./harness";
import { rejectsSideChatImages, useApp } from "./app-store";
import { attachSideChatFiles } from "./ui/side-chat-attachments";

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
      antigravity: { id: "antigravity", label: "Antigravity", installed: true, binPath: "/example/agy", version: "1.0.0" },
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

function nextCwd(prefix = "/path/to/workspace"): string {
  tabSeq += 1;
  return `${prefix}-${tabSeq}`;
}

function makeTab(harness: HarnessId, cwd = nextCwd()): string {
  useApp.setState({ activeTabId: null });
  useApp.getState().setHarness(harness);
  useApp.getState().newChat(cwd);
  const id = useApp.getState().activeTabId!;
  useApp.setState((s) => ({
    tabs: { ...s.tabs, [id]: { ...s.tabs[id], harness } },
  }));
  return id;
}

function makeImageAttachment(id = "img-1", data = "iVBORw0KGgo=", name = "shot.png"): AttachmentItem {
  return {
    id,
    kind: "image",
    index: 1,
    name,
    mediaType: "image/png",
    data,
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

function getThread(mainId: string, threadId: string) {
  return useApp.getState().sideChats[mainId]?.threads.find((t) => t.id === threadId);
}

describe("sending side chat files", () => {
  it("sends in-workspace and external file references without a text draft or image support", async () => {
    const cwd = nextCwd();
    const mainId = makeTab("codex", cwd);
    const threadId = useApp.getState().createSideChatThread(mainId)!;
    useApp.setState((state) => ({
      tabs: {
        ...state.tabs,
        [mainId]: {
          ...state.tabs[mainId],
          chat: {
            ...state.tabs[mainId].chat,
            acp: { configOptions: [], commands: [], supportsImages: false },
          },
        },
      },
    }));
    const paths = [`${cwd}/docs/draft notes.md`, "/path/to/shared/reference.csv"];
    await attachSideChatFiles({
      files: paths,
      supportsImages: false,
      supportsFiles: true,
      onAdd: (items) => useApp.getState().addSideChatAttachments(items, mainId, threadId),
      onToast: vi.fn(),
    });

    vi.spyOn(mock, "acpStart").mockResolvedValueOnce(undefined);
    const promptSpy = vi.spyOn(mock, "acpPrompt").mockResolvedValueOnce(undefined);
    await useApp.getState().sendSideChat(undefined, mainId, threadId);

    expect(promptSpy).toHaveBeenCalledWith(
      `btw:${mainId}:${threadId}`, '@"docs/draft notes.md" @/path/to/shared/reference.csv', [],
    );
    const thread = getThread(mainId, threadId)!;
    expect(thread.title).toBe("draft notes.md");
    expect(thread.attachments).toEqual([]);
    expect(thread.chat.items.find((item) => item.kind === "user")).toMatchObject({
      text: "",
      images: [],
      attachments: [
        { name: "draft notes.md", path: paths[0] },
        { name: "reference.csv", path: paths[1] },
      ],
    });
  });

  it("sends a file, image, and quote together in the selected side thread", async () => {
    const cwd = nextCwd();
    const mainId = makeTab("claude", cwd);
    useApp.getState().askInSideChat("Quoted text", mainId);
    const threadId = useApp.getState().sideChats[mainId].activeId;
    const otherThreadId = useApp.getState().createSideChatThread(mainId)!;
    const file: AttachmentItem = { id: "source", kind: "code", index: 1, name: "app.ts", path: `${cwd}/app.ts` };
    const img = makeImageAttachment();
    useApp.getState().addSideChatAttachments([file, img], mainId, threadId);
    useApp.getState().setSideChatDraft("Compare with the attachment", mainId, threadId);

    vi.spyOn(mock, "startSession").mockImplementationOnce(async ({ tabId }) => {
      queueMicrotask(() => emitEvent(tabId, { kind: "init", response: { models: [] } }));
    });
    const sendSpy = vi.spyOn(mock, "sendUserMessage").mockResolvedValueOnce(undefined);
    await useApp.getState().sendSideChat(undefined, mainId, threadId);

    expect(sendSpy).toHaveBeenCalledWith(
      `btw:${mainId}:${threadId}`,
      "@app.ts\n\n> Quoted text\n\nCompare with the attachment",
      [{ mediaType: img.mediaType, data: img.data }],
    );
    expect(useApp.getState().tabs[mainId].attachments).toEqual([]);
    expect(getThread(mainId, otherThreadId)?.chat.items).toEqual([]);
    expect(getThread(mainId, threadId)?.chat.items.find((item) => item.kind === "user")).toMatchObject({
      attachments: [file, img],
      text: "> Quoted text\n\nCompare with the attachment",
    });
  });

  it("restores the message and keeps both file attachments if another file is added while a send fails", async () => {
    const cwd = nextCwd();
    const mainId = makeTab("codex", cwd);
    const threadId = useApp.getState().createSideChatThread(mainId)!;
    const first: AttachmentItem = { id: "first", kind: "doc", index: 1, name: "first.md", path: `${cwd}/first.md` };
    const second: AttachmentItem = { id: "second", kind: "doc", index: 1, name: "second.md", path: `${cwd}/second.md` };
    useApp.getState().setSideChatDraft("Review this document", mainId, threadId);
    useApp.getState().addSideChatAttachments([first], mainId, threadId);

    vi.spyOn(mock, "acpStart").mockResolvedValueOnce(undefined);
    let rejectPrompt!: (error: Error) => void;
    const promptSpy = vi.spyOn(mock, "acpPrompt").mockImplementationOnce(
      () => new Promise((_, reject) => { rejectPrompt = reject; }),
    );
    const sending = useApp.getState().sendSideChat(undefined, mainId, threadId);
    await vi.waitFor(() => expect(promptSpy).toHaveBeenCalledTimes(1));
    useApp.getState().addSideChatAttachments([second], mainId, threadId);
    rejectPrompt(new Error("Prompt delivery failed"));
    await sending;

    expect(getThread(mainId, threadId)).toMatchObject({
      draft: "Review this document",
      attachments: [first, { ...second, index: 2 }],
    });
  });
});

describe("1) Pure-image send through sendSideChat across supported harnesses", () => {
  it("sends pure image on Claude via sendUserMessage and records matching user item", async () => {
    const mainId = makeTab("claude");
    useApp.getState().openSideChat(mainId);
    const threadId = useApp.getState().sideChats[mainId].activeId;
    const img = makeImageAttachment("claude-img", "Q0xBVURF", "claude.png");

    useApp.getState().addSideChatAttachments([img], mainId, threadId);

    const startSpy = vi.spyOn(mock, "startSession").mockImplementationOnce(async (args) => {
      queueMicrotask(() => emitEvent(args.tabId, { kind: "init", response: { models: [] } }));
    });
    const sendSpy = vi.spyOn(mock, "sendUserMessage").mockResolvedValueOnce(undefined);

    await useApp.getState().sendSideChat(undefined, mainId, threadId);

    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith(
      `btw:${mainId}:${threadId}`,
      "",
      [{ mediaType: "image/png", data: "Q0xBVURF" }],
    );

    const thread = getThread(mainId, threadId)!;
    expect(thread.attachments).toEqual([]);
    expect(thread.title).toBe("[1 张图片]");
    const userItem = thread.chat.items.find((item) => item.kind === "user");
    expect(userItem).toMatchObject({
      kind: "user",
      text: "",
      images: [{ id: "claude-img", mediaType: "image/png", data: "Q0xBVURF" }],
      attachments: [expect.objectContaining({ id: "claude-img", name: "claude.png", data: "Q0xBVURF" })],
    });
  });

  it.each(["codex", "antigravity", "pi", "opencode", "kimi"] as const)(
    "sends pure image on %s via acpPrompt and records matching user item",
    async (harness) => {
      const mainId = makeTab(harness);
      useApp.getState().openSideChat(mainId);
      const threadId = useApp.getState().sideChats[mainId].activeId;
      const img = makeImageAttachment(`${harness}-img`, `DATA_${harness}`, `${harness}.png`);

      useApp.getState().addSideChatAttachments([img], mainId, threadId);

      const startSpy = vi.spyOn(mock, "acpStart").mockResolvedValueOnce(undefined);
      const promptSpy = vi.spyOn(mock, "acpPrompt").mockResolvedValueOnce(undefined);

      await useApp.getState().sendSideChat(undefined, mainId, threadId);

      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(promptSpy).toHaveBeenCalledWith(
        `btw:${mainId}:${threadId}`,
        "",
        [{ mediaType: "image/png", data: `DATA_${harness}` }],
      );

      const thread = getThread(mainId, threadId)!;
      expect(thread.attachments).toEqual([]);
      expect(thread.title).toBe("[1 张图片]");
      const userItem = thread.chat.items.find((item) => item.kind === "user");
      expect(userItem).toMatchObject({
        kind: "user",
        text: "",
        images: [{ id: `${harness}-img`, mediaType: "image/png", data: `DATA_${harness}` }],
        attachments: [expect.objectContaining({ id: `${harness}-img`, name: `${harness}.png` })],
      });
    },
  );

  it("sends pure image on a ready plugin declaring chat.side and chat.images", async () => {
    const plugin = makePlugin("plugin.vision", [
      "session.resume",
      "session.fork",
      "chat.side",
      "chat.images",
    ]);
    registerPlugins([plugin]);
    useApp.setState({ plugins: [plugin] });

    const mainId = makeTab(plugin.id);
    useApp.getState().openSideChat(mainId);
    const threadId = useApp.getState().sideChats[mainId].activeId;
    const img = makeImageAttachment("plugin-img", "UExVR0lO", "plugin.png");

    useApp.getState().addSideChatAttachments([img], mainId, threadId);

    const startSpy = vi.spyOn(mock, "acpStart").mockResolvedValueOnce(undefined);
    const promptSpy = vi.spyOn(mock, "acpPrompt").mockResolvedValueOnce(undefined);

    await useApp.getState().sendSideChat(undefined, mainId, threadId);

    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(promptSpy).toHaveBeenCalledWith(
      `btw:${mainId}:${threadId}`,
      "",
      [{ mediaType: "image/png", data: "UExVR0lO" }],
    );
    expect(getThread(mainId, threadId)?.attachments).toEqual([]);
  });
});

describe("2) Per-thread image draft isolation, removal, and clearing", () => {
  it("isolates image drafts across threads and handles remove/clear/send independently", async () => {
    const mainId = makeTab("claude");
    useApp.getState().openSideChat(mainId);
    const threadA = useApp.getState().sideChats[mainId].activeId;
    const threadB = useApp.getState().createSideChatThread(mainId)!;

    const imgA1 = makeImageAttachment("a1", "QUEx", "a1.png");
    const imgA2 = makeImageAttachment("a2", "QUEy", "a2.png");
    const imgB1 = makeImageAttachment("b1", "QkIx", "b1.png");

    // threadB is currently active; explicitly adding to threadA must land only in threadA.
    useApp.getState().addSideChatAttachments([imgA1, imgA2], mainId, threadA);
    useApp.getState().addSideChatAttachments([imgB1], mainId, threadB);

    expect(getThread(mainId, threadA)?.attachments?.map((a) => ({ id: a.id, index: a.index }))).toEqual([
      { id: "a1", index: 1 },
      { id: "a2", index: 2 },
    ]);
    expect(getThread(mainId, threadB)?.attachments?.map((a) => ({ id: a.id, index: a.index }))).toEqual([
      { id: "b1", index: 1 },
    ]);

    // Removing one image from threadA re-indexes remaining images and does not affect threadB.
    useApp.getState().removeSideChatAttachment("a1", mainId, threadA);
    expect(getThread(mainId, threadA)?.attachments?.map((a) => ({ id: a.id, index: a.index }))).toEqual([
      { id: "a2", index: 1 },
    ]);
    expect(getThread(mainId, threadB)?.attachments?.map((a) => a.id)).toEqual(["b1"]);

    // Sending threadA clears threadA draft without touching threadB.
    const startSpy = vi.spyOn(mock, "startSession").mockImplementationOnce(async (args) => {
      queueMicrotask(() => emitEvent(args.tabId, { kind: "init", response: { models: [] } }));
    });
    const sendSpy = vi.spyOn(mock, "sendUserMessage").mockResolvedValueOnce(undefined);
    await useApp.getState().sendSideChat(undefined, mainId, threadA);

    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith(
      `btw:${mainId}:${threadA}`,
      "",
      [{ mediaType: "image/png", data: "QUEy" }],
    );
    expect(getThread(mainId, threadA)?.attachments).toEqual([]);
    expect(getThread(mainId, threadB)?.attachments?.map((a) => a.id)).toEqual(["b1"]);

    // Clearing threadB empties its image draft cleanly.
    useApp.getState().clearSideChat(mainId, threadB);
    expect(getThread(mainId, threadB)?.attachments).toEqual([]);
  });
});

describe("3) Real store capability checks block unsupported runtimes and plugins", () => {
  it("blocks adding and sending images when main ACP tab reports supportsImages: false", async () => {
    const mainId = makeTab("codex");
    useApp.getState().openSideChat(mainId);
    const threadId = useApp.getState().sideChats[mainId].activeId;
    const img = makeImageAttachment("blocked-main", "QkxPQ0s=");

    useApp.setState((s) => ({
      tabs: {
        ...s.tabs,
        [mainId]: {
          ...s.tabs[mainId],
          chat: {
            ...s.tabs[mainId].chat,
            acp: { configOptions: [], commands: [], supportsImages: false },
          },
        },
      },
    }));

    expect(rejectsSideChatImages(useApp.getState().tabs[mainId], getThread(mainId, threadId))).toBe(true);

    useApp.getState().addSideChatAttachments([img], mainId, threadId);
    expect(getThread(mainId, threadId)?.attachments ?? []).toEqual([]);
    expect(useApp.getState().toast).toMatchObject({
      text: "此运行环境不支持图片",
      level: "warn",
    });

    // Even if an image was attached prior to supportsImages turning false, sendSideChat must refuse it.
    useApp.setState((s) => ({
      toast: null,
      sideChats: {
        ...s.sideChats,
        [mainId]: {
          ...s.sideChats[mainId],
          threads: s.sideChats[mainId].threads.map((t) =>
            t.id === threadId ? { ...t, attachments: [img] } : t,
          ),
        },
      },
    }));

    const startSpy = vi.spyOn(mock, "acpStart");
    const promptSpy = vi.spyOn(mock, "acpPrompt");
    await useApp.getState().sendSideChat(undefined, mainId, threadId);

    expect(startSpy).not.toHaveBeenCalled();
    expect(promptSpy).not.toHaveBeenCalled();
    expect(getThread(mainId, threadId)?.attachments).toEqual([img]);
    expect(useApp.getState().toast).toMatchObject({
      text: "此运行环境不支持图片",
      level: "warn",
    });
  });

  it("blocks adding and sending images when side thread itself reports supportsImages: false", async () => {
    const mainId = makeTab("antigravity");
    useApp.getState().openSideChat(mainId);
    const threadId = useApp.getState().sideChats[mainId].activeId;
    const img = makeImageAttachment("blocked-side", "U0lERQ==");

    useApp.setState((s) => ({
      tabs: {
        ...s.tabs,
        [mainId]: {
          ...s.tabs[mainId],
          chat: {
            ...s.tabs[mainId].chat,
            acp: { configOptions: [], commands: [], supportsImages: true },
          },
        },
      },
      sideChats: {
        ...s.sideChats,
        [mainId]: {
          ...s.sideChats[mainId],
          threads: s.sideChats[mainId].threads.map((t) =>
            t.id === threadId
              ? {
                  ...t,
                  chat: {
                    ...t.chat,
                    acp: { configOptions: [], commands: [], supportsImages: false },
                  },
                }
              : t,
          ),
        },
      },
    }));

    expect(rejectsSideChatImages(useApp.getState().tabs[mainId], getThread(mainId, threadId))).toBe(true);

    useApp.getState().addSideChatAttachments([img], mainId, threadId);
    expect(getThread(mainId, threadId)?.attachments ?? []).toEqual([]);
    expect(useApp.getState().toast).toMatchObject({
      text: "此运行环境不支持图片",
      level: "warn",
    });

    useApp.setState((s) => ({
      toast: null,
      sideChats: {
        ...s.sideChats,
        [mainId]: {
          ...s.sideChats[mainId],
          threads: s.sideChats[mainId].threads.map((t) =>
            t.id === threadId ? { ...t, attachments: [img] } : t,
          ),
        },
      },
    }));

    const promptSpy = vi.spyOn(mock, "acpPrompt");
    await useApp.getState().sendSideChat(undefined, mainId, threadId);

    expect(promptSpy).not.toHaveBeenCalled();
    expect(getThread(mainId, threadId)?.attachments).toEqual([img]);
    expect(useApp.getState().toast).toMatchObject({
      text: "此运行环境不支持图片",
      level: "warn",
    });
  });

  it("blocks adding and sending images for plugins lacking chat.images capability", async () => {
    const plugin = makePlugin("plugin.text-only", ["session.resume", "session.fork", "chat.side"]);
    registerPlugins([plugin]);
    useApp.setState({ plugins: [plugin] });

    const mainId = makeTab(plugin.id);
    useApp.getState().openSideChat(mainId);
    const threadId = useApp.getState().sideChats[mainId].activeId;
    const img = makeImageAttachment("blocked-plugin", "Tk9JTUc=");

    expect(rejectsSideChatImages(useApp.getState().tabs[mainId], getThread(mainId, threadId))).toBe(true);

    useApp.getState().addSideChatAttachments([img], mainId, threadId);
    expect(getThread(mainId, threadId)?.attachments ?? []).toEqual([]);
    expect(useApp.getState().toast).toMatchObject({
      text: "此运行环境不支持图片",
      level: "warn",
    });

    useApp.setState((s) => ({
      toast: null,
      sideChats: {
        ...s.sideChats,
        [mainId]: {
          ...s.sideChats[mainId],
          threads: s.sideChats[mainId].threads.map((t) =>
            t.id === threadId ? { ...t, attachments: [img] } : t,
          ),
        },
      },
    }));

    const startSpy = vi.spyOn(mock, "acpStart");
    const promptSpy = vi.spyOn(mock, "acpPrompt");
    await useApp.getState().sendSideChat(undefined, mainId, threadId);

    expect(startSpy).not.toHaveBeenCalled();
    expect(promptSpy).not.toHaveBeenCalled();
    expect(getThread(mainId, threadId)?.attachments).toEqual([img]);
    expect(useApp.getState().toast).toMatchObject({
      text: "此运行环境不支持图片",
      level: "warn",
    });
  });

  it("blocks adding and sending file attachments for plugins lacking chat.files while still allowing images", async () => {
    const plugin = makePlugin("plugin.images-only", ["session.resume", "session.fork", "chat.side", "chat.images"]);
    registerPlugins([plugin]);
    useApp.setState({ plugins: [plugin] });

    const cwd = nextCwd();
    const mainId = makeTab(plugin.id, cwd);
    useApp.getState().openSideChat(mainId);
    const threadId = useApp.getState().sideChats[mainId].activeId;
    const file: AttachmentItem = { id: "blocked-file", kind: "doc", index: 1, name: "spec.md", path: `${cwd}/spec.md` };
    const img = makeImageAttachment("allowed-img", "QUxMT1dFRA==");

    useApp.getState().addSideChatAttachments([file, img], mainId, threadId);
    expect(getThread(mainId, threadId)?.attachments?.map((a) => a.id)).toEqual(["allowed-img"]);
    expect(useApp.getState().toast).toMatchObject({
      text: "此运行环境不支持文件引用",
      level: "warn",
    });

    // Even if a file attachment is present in state, sendSideChat must refuse it.
    useApp.setState((s) => ({
      toast: null,
      sideChats: {
        ...s.sideChats,
        [mainId]: {
          ...s.sideChats[mainId],
          threads: s.sideChats[mainId].threads.map((t) =>
            t.id === threadId ? { ...t, attachments: [file] } : t,
          ),
        },
      },
    }));

    const startSpy = vi.spyOn(mock, "acpStart");
    const promptSpy = vi.spyOn(mock, "acpPrompt");
    await useApp.getState().sendSideChat(undefined, mainId, threadId);

    expect(startSpy).not.toHaveBeenCalled();
    expect(promptSpy).not.toHaveBeenCalled();
    expect(getThread(mainId, threadId)?.attachments).toEqual([file]);
    expect(useApp.getState().toast).toMatchObject({
      text: "此运行环境不支持文件引用",
      level: "warn",
    });
  });
});

describe("4) Startup failure and prompt send failure restore images", () => {
  it("restores images and title when Claude startSession rejects", async () => {
    const mainId = makeTab("claude");
    useApp.getState().openSideChat(mainId);
    const threadId = useApp.getState().sideChats[mainId].activeId;
    const img = makeImageAttachment("fail-start", "RkFJTF9TVEFSVA==");

    useApp.getState().addSideChatAttachments([img], mainId, threadId);
    vi.spyOn(mock, "startSession").mockRejectedValueOnce(new Error("launch failed"));

    await useApp.getState().sendSideChat(undefined, mainId, threadId);

    const thread = getThread(mainId, threadId)!;
    expect(thread.title).toBe("侧边聊天");
    expect(thread.attachments).toEqual([expect.objectContaining({ id: "fail-start", data: "RkFJTF9TVEFSVA==" })]);
  });

  it("restores images when Claude exits before init", async () => {
    const mainId = makeTab("claude");
    useApp.getState().openSideChat(mainId);
    const threadId = useApp.getState().sideChats[mainId].activeId;
    const img = makeImageAttachment("fail-exit", "RVhJVA==");

    useApp.getState().addSideChatAttachments([img], mainId, threadId);
    vi.spyOn(mock, "startSession").mockImplementationOnce(async (args) => {
      queueMicrotask(() => emitEvent(args.tabId, { kind: "exit", code: 1 }));
    });

    await useApp.getState().sendSideChat(undefined, mainId, threadId);

    const thread = getThread(mainId, threadId)!;
    expect(thread.title).toBe("侧边聊天");
    expect(thread.attachments).toEqual([expect.objectContaining({ id: "fail-exit", data: "RVhJVA==" })]);
  });

  it("restores images when ACP acpStart rejects", async () => {
    const mainId = makeTab("antigravity");
    useApp.getState().openSideChat(mainId);
    const threadId = useApp.getState().sideChats[mainId].activeId;
    const img = makeImageAttachment("fail-acp-start", "QUNQX1NUQVJU");

    useApp.getState().addSideChatAttachments([img], mainId, threadId);
    vi.spyOn(mock, "acpStart").mockRejectedValueOnce(new Error("acp boot failed"));

    await useApp.getState().sendSideChat(undefined, mainId, threadId);

    const thread = getThread(mainId, threadId)!;
    expect(thread.title).toBe("侧边聊天");
    expect(thread.attachments).toEqual([expect.objectContaining({ id: "fail-acp-start", data: "QUNQX1NUQVJU" })]);
  });

  it("restores images when Claude sendUserMessage rejects after startup", async () => {
    const mainId = makeTab("claude");
    useApp.getState().openSideChat(mainId);
    const threadId = useApp.getState().sideChats[mainId].activeId;
    const img = makeImageAttachment("fail-send-claude", "U0VORF9GQUlM");

    useApp.getState().addSideChatAttachments([img], mainId, threadId);
    vi.spyOn(mock, "startSession").mockImplementationOnce(async (args) => {
      queueMicrotask(() => emitEvent(args.tabId, { kind: "init", response: { models: [] } }));
    });
    vi.spyOn(mock, "sendUserMessage").mockRejectedValueOnce(new Error("stdin broken"));

    await useApp.getState().sendSideChat(undefined, mainId, threadId);

    const thread = getThread(mainId, threadId)!;
    expect(thread.chat.status).toBe("idle");
    expect(thread.title).toBe("侧边聊天");
    expect(thread.attachments).toEqual([expect.objectContaining({ id: "fail-send-claude", data: "U0VORF9GQUlM" })]);
  });

  it("restores images when ACP acpPrompt rejects after acpStart", async () => {
    const mainId = makeTab("codex");
    useApp.getState().openSideChat(mainId);
    const threadId = useApp.getState().sideChats[mainId].activeId;
    const img = makeImageAttachment("fail-send-codex", "QUNQX1BST01QVA==");

    useApp.getState().addSideChatAttachments([img], mainId, threadId);
    vi.spyOn(mock, "acpStart").mockResolvedValueOnce(undefined);
    vi.spyOn(mock, "acpPrompt").mockRejectedValueOnce(new Error("prompt failed"));

    await useApp.getState().sendSideChat(undefined, mainId, threadId);

    const thread = getThread(mainId, threadId)!;
    expect(thread.chat.status).toBe("idle");
    expect(thread.title).toBe("侧边聊天");
    expect(thread.attachments).toEqual([expect.objectContaining({ id: "fail-send-codex", data: "QUNQX1BST01QVA==" })]);
  });
});

describe("5) Failure merges old failed images while preserving new user input", () => {
  it("keeps newly typed text AND restores old failed image on startup failure", async () => {
    const mainId = makeTab("claude");
    useApp.getState().openSideChat(mainId);
    const threadId = useApp.getState().sideChats[mainId].activeId;
    const oldImg = makeImageAttachment("old-img", "T0xEX0lNRw==", "old.png");

    useApp.getState().addSideChatAttachments([oldImg], mainId, threadId);

    let rejectStart!: (err: Error) => void;
    const startSpy = vi.spyOn(mock, "startSession").mockImplementationOnce(
      () => new Promise((_, reject) => { rejectStart = reject; }),
    );

    const pending = useApp.getState().sendSideChat(undefined, mainId, threadId);
    await vi.waitFor(() => expect(startSpy).toHaveBeenCalledTimes(1));

    useApp.getState().setSideChatDraft("typed while starting", mainId, threadId);
    rejectStart(new Error("startup boom"));
    await pending;

    const thread = getThread(mainId, threadId)!;
    expect(thread.draft).toBe("typed while starting");
    expect(thread.attachments?.map((a) => a.id)).toContain("old-img");
    expect(thread.attachments?.find((a) => a.id === "old-img")?.data).toBe("T0xEX0lNRw==");
  });

  it("merges old failed image with newly added image and new text on startup failure", async () => {
    const mainId = makeTab("claude");
    useApp.getState().openSideChat(mainId);
    const threadId = useApp.getState().sideChats[mainId].activeId;
    const oldImg = makeImageAttachment("old-merge", "T0xEX01FUkdF", "old.png");
    const newImg = makeImageAttachment("new-merge", "TkVXX01FUkdF", "new.png");

    useApp.getState().setSideChatDraft("old text", mainId, threadId);
    useApp.getState().addSideChatAttachments([oldImg], mainId, threadId);

    let rejectStart!: (err: Error) => void;
    const startSpy = vi.spyOn(mock, "startSession").mockImplementationOnce(
      () => new Promise((_, reject) => { rejectStart = reject; }),
    );

    const pending = useApp.getState().sendSideChat(undefined, mainId, threadId);
    await vi.waitFor(() => expect(startSpy).toHaveBeenCalledTimes(1));

    useApp.getState().setSideChatDraft("new text", mainId, threadId);
    useApp.getState().addSideChatAttachments([newImg], mainId, threadId);
    rejectStart(new Error("startup boom 2"));
    await pending;

    const thread = getThread(mainId, threadId)!;
    expect(thread.draft).toBe("new text");
    expect(thread.attachments).toHaveLength(2);
    expect(thread.attachments?.map((a) => a.id)).toEqual(expect.arrayContaining(["old-merge", "new-merge"]));
    expect(thread.attachments?.find((a) => a.id === "old-merge")?.data).toBe("T0xEX01FUkdF");
    expect(thread.attachments?.find((a) => a.id === "new-merge")?.data).toBe("TkVXX01FUkdF");
  });

  it("merges old failed image with newly added image and text on prompt send failure", async () => {
    const mainId = makeTab("codex");
    useApp.getState().openSideChat(mainId);
    const threadId = useApp.getState().sideChats[mainId].activeId;
    const oldImg = makeImageAttachment("prompt-old", "UFJPTVBUX09MRA==", "old.png");
    const newImg = makeImageAttachment("prompt-new", "UFJPTVBUX05FVw==", "new.png");

    useApp.getState().addSideChatAttachments([oldImg], mainId, threadId);

    vi.spyOn(mock, "acpStart").mockResolvedValueOnce(undefined);
    let rejectPrompt!: (err: Error) => void;
    const promptSpy = vi.spyOn(mock, "acpPrompt").mockImplementationOnce(
      () => new Promise((_, reject) => { rejectPrompt = reject; }),
    );

    const pending = useApp.getState().sendSideChat(undefined, mainId, threadId);
    await vi.waitFor(() => expect(promptSpy).toHaveBeenCalledTimes(1));

    useApp.getState().setSideChatDraft("follow-up draft", mainId, threadId);
    useApp.getState().addSideChatAttachments([newImg], mainId, threadId);
    rejectPrompt(new Error("prompt write failed"));
    await pending;

    const thread = getThread(mainId, threadId)!;
    expect(thread.draft).toBe("follow-up draft");
    expect(thread.attachments).toHaveLength(2);
    expect(thread.attachments?.map((a) => a.id)).toEqual(expect.arrayContaining(["prompt-old", "prompt-new"]));
  });
});

describe("6) Existing pure-image side chat draft is not occupied by /btw handoff", () => {
  it("opens a fresh thread for unavailable /btw draft handoff instead of clobbering pure-image draft", async () => {
    const mainId = makeTab("claude");
    useApp.getState().openSideChat(mainId);
    const existingThreadId = useApp.getState().sideChats[mainId].activeId;
    const img = makeImageAttachment("keep-me", "S0VFUF9NRQ==", "keep.png");

    useApp.getState().addSideChatAttachments([img], mainId, existingThreadId);
    expect(getThread(mainId, existingThreadId)?.draft).toBe("");
    expect(getThread(mainId, existingThreadId)?.attachments).toHaveLength(1);

    useApp.setState({ guardEnabled: false, localClaudeBin: null });
    useApp.getState().setDraft("/btw handoff while unavailable");
    await useApp.getState().send();

    const panel = useApp.getState().sideChats[mainId];
    expect(panel.threads).toHaveLength(2);
    expect(panel.activeId).not.toBe(existingThreadId);

    const original = getThread(mainId, existingThreadId)!;
    expect(original.draft).toBe("");
    expect(original.attachments).toEqual([expect.objectContaining({ id: "keep-me", data: "S0VFUF9NRQ==" })]);

    const handedOff = getThread(mainId, panel.activeId)!;
    expect(handedOff.draft).toBe("handoff while unavailable");
    expect(handedOff.attachments ?? []).toEqual([]);
  });

  it("opens a fresh thread for launchable /btw send instead of occupying a thread with pure-image draft", async () => {
    const mainId = makeTab("claude");
    useApp.getState().openSideChat(mainId);
    const existingThreadId = useApp.getState().sideChats[mainId].activeId;
    const img = makeImageAttachment("keep-launch", "S0VFUF9MQVVOQ0g=", "keep2.png");

    useApp.getState().addSideChatAttachments([img], mainId, existingThreadId);

    const startSpy = vi.spyOn(mock, "startSession").mockImplementationOnce(async (args) => {
      queueMicrotask(() => emitEvent(args.tabId, { kind: "init", response: { models: [] } }));
    });
    const sendSpy = vi.spyOn(mock, "sendUserMessage").mockResolvedValueOnce(undefined);

    useApp.getState().setDraft("/btw quick question");
    await useApp.getState().send();

    const panel = useApp.getState().sideChats[mainId];
    expect(panel.threads).toHaveLength(2);
    expect(panel.activeId).not.toBe(existingThreadId);

    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith(`btw:${mainId}:${panel.activeId}`, "quick question", []);

    const original = getThread(mainId, existingThreadId)!;
    expect(original.chat.items).toEqual([]);
    expect(original.draft).toBe("");
    expect(original.attachments).toEqual([expect.objectContaining({ id: "keep-launch", data: "S0VFUF9MQVVOQ0g=" })]);
  });
});
