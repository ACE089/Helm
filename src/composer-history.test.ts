import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "./bridge/mock";
import type { Bridge } from "./bridge/types";
import {
  collectPromptHistory,
  stepComposerHistory,
  stepSideChatHistory,
  type ComposerDraftSnapshot,
  type SideChatDraftSnapshot,
} from "./chat/input-history";
import type { AttachmentItem, DraftSegment } from "./chat/composer-model";
import type { Item, UserImage } from "./chat/types";

const mockBridge = createMockBridge("local");

vi.mock("./bridge", () => ({
  bridge: new Proxy({} as Bridge, {
    get(_target, property) {
      return mockBridge[property as keyof Bridge];
    },
  }),
}));

import { useApp } from "./app-store";

beforeAll(async () => {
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

beforeEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function createDraftWithAttachments(): {
  segments: DraftSegment[];
  attachments: AttachmentItem[];
  images: UserImage[];
  draft: string;
} {
  const fileAtt: AttachmentItem = {
    id: "att-file-1",
    kind: "code",
    index: 1,
    name: "index.ts",
    path: "/path/to/workspace/src/index.ts",
  };
  const imgAtt: AttachmentItem = {
    id: "att-img-1",
    kind: "image",
    index: 1,
    name: "shot.png",
    mediaType: "image/png",
    data: "iVBORw0KGgo=",
  };
  const segments: DraftSegment[] = [
    { type: "text", text: "draft with " },
    { type: "mention", attachmentId: fileAtt.id, label: "index.ts", path: fileAtt.path, kind: "code" },
    { type: "text", text: " " },
  ];
  return {
    draft: "draft with @index.ts ",
    segments,
    attachments: [fileAtt, imgAtt],
    images: [{ id: imgAtt.id, mediaType: "image/png", data: "iVBORw0KGgo=" }],
  };
}

function stepTabHistory(tabId: string, direction: "up" | "down"): boolean {
  const tab = useApp.getState().tabs[tabId];
  const history = collectPromptHistory(tab.chat.items);
  const current: ComposerDraftSnapshot = {
    draft: tab.draft,
    segments: tab.segments,
    attachments: tab.attachments,
    images: tab.images,
  };
  const next = stepComposerHistory(history, tab.composerHistory ?? null, current, direction);
  if (!next) return false;
  useApp.getState().applyComposerHistory(tabId, next.draft, next.history);
  return true;
}

describe("main composer history, recall, and hidden-attachment safety", () => {
  it("prevents sending hidden attachments while browsing history and preserves saved draft across tab switches", async () => {
    useApp.getState().newChat("/path/to/workspace/proj-a");
    const tabA = useApp.getState().activeTabId!;
    const richDraft = createDraftWithAttachments();

    useApp.setState((state) => ({
      tabs: {
        ...state.tabs,
        [tabA]: {
          ...state.tabs[tabA],
          live: true,
          draft: richDraft.draft,
          segments: richDraft.segments,
          attachments: richDraft.attachments,
          images: richDraft.images,
          chat: {
            ...state.tabs[tabA].chat,
            status: "idle",
            sessionId: "sess-a",
            items: [
              { kind: "user", id: "u1", text: "older prompt", images: [] },
              { kind: "assistant", id: "a1", messageId: "m1", blocks: [{ kind: "text", text: "ok" }], streamed: false },
              { kind: "user", id: "u2", text: "latest prompt", images: [] },
            ],
          },
        },
      },
    }));

    // Up from partial draft with attachments/mentions enters history and hides/removes active attachments.
    expect(stepTabHistory(tabA, "up")).toBe(true);
    expect(useApp.getState().tabs[tabA].draft).toBe("latest prompt");
    expect(useApp.getState().tabs[tabA].attachments).toEqual([]);
    expect(useApp.getState().tabs[tabA].images).toEqual([]);

    // Switch to another tab and back: saved draft & history position survive.
    useApp.getState().newChat("/path/to/workspace/proj-b");
    const tabB = useApp.getState().activeTabId!;
    expect(tabB).not.toBe(tabA);
    useApp.getState().selectTab(tabA);

    expect(useApp.getState().tabs[tabA].draft).toBe("latest prompt");
    expect(useApp.getState().tabs[tabA].composerHistory?.savedDraft.attachments).toEqual(richDraft.attachments);

    // Down restores exact unsent draft including mentions & attachments.
    expect(stepTabHistory(tabA, "down")).toBe(true);
    expect(useApp.getState().tabs[tabA].draft).toBe(richDraft.draft);
    expect(useApp.getState().tabs[tabA].segments).toEqual(richDraft.segments);
    expect(useApp.getState().tabs[tabA].attachments).toEqual(richDraft.attachments);
    expect(useApp.getState().tabs[tabA].images).toEqual(richDraft.images);
    expect(useApp.getState().tabs[tabA].composerHistory).toBeNull();

    // Up again, then send(): must send ONLY the history text, never savedDraft's attachments/images.
    expect(stepTabHistory(tabA, "up")).toBe(true);
    const sendSpy = vi.spyOn(mockBridge, "sendUserMessage").mockResolvedValue(undefined);
    await useApp.getState().send();

    expect(sendSpy).toHaveBeenCalledWith(tabA, "latest prompt", []);
    expect(useApp.getState().tabs[tabA].draft).toBe("");
    expect(useApp.getState().tabs[tabA].attachments).toEqual([]);
    expect(useApp.getState().tabs[tabA].images).toEqual([]);
    expect(useApp.getState().tabs[tabA].composerHistory).toBeNull();
  });

  it("keeps displaced draft incl attachments recoverable via Down and reaches prior prompts via Up on recallMessage", async () => {
    useApp.getState().newChat("/path/to/workspace/proj-recall");
    const tabId = useApp.getState().activeTabId!;
    const richDraft = createDraftWithAttachments();
    const recalledAtt: AttachmentItem = {
      id: "rec-att",
      kind: "doc",
      index: 1,
      name: "README.md",
      path: "/path/to/workspace/README.md",
    };

    const items: Item[] = [
      { kind: "user", id: "u1", text: "first prompt", images: [] },
      { kind: "assistant", id: "a1", messageId: "m1", blocks: [{ kind: "text", text: "r1" }], streamed: false },
      {
        kind: "user",
        id: "u2",
        text: "second prompt",
        images: [],
        attachments: [recalledAtt],
        segments: [{ type: "text", text: "second prompt" }],
      },
      { kind: "assistant", id: "a2", messageId: "m2", blocks: [{ kind: "text", text: "r2" }], streamed: false },
    ];

    useApp.setState((state) => ({
      tabs: {
        ...state.tabs,
        [tabId]: {
          ...state.tabs[tabId],
          live: false,
          draft: richDraft.draft,
          segments: richDraft.segments,
          attachments: richDraft.attachments,
          images: richDraft.images,
          chat: { ...state.tabs[tabId].chat, status: "idle", items },
        },
      },
    }));

    await useApp.getState().recallMessage(tabId, "u2");

    // Composer now holds recalled message u2; displaced draft is retained in tab.composerHistory
    // and composerFocusSeq advances so the editor receives focus for immediate keyboard use.
    expect(useApp.getState().tabs[tabId].draft).toBe("second prompt");
    expect(useApp.getState().tabs[tabId].attachments).toEqual([recalledAtt]);
    expect(useApp.getState().tabs[tabId].composerFocusSeq).toBe(1);
    expect(useApp.getState().tabs[tabId].composerHistory?.savedDraft.attachments).toEqual(richDraft.attachments);

    // Switch away and back: displaced draft survives tab switch.
    useApp.getState().newChat("/path/to/workspace/proj-other");
    useApp.getState().selectTab(tabId);

    // Up reaches prior prompt u1 with no active attachments.
    expect(stepTabHistory(tabId, "up")).toBe(true);
    expect(useApp.getState().tabs[tabId].draft).toBe("first prompt");
    expect(useApp.getState().tabs[tabId].attachments).toEqual([]);
    expect(stepTabHistory(tabId, "up")).toBe(false);

    // Down steps back to recalled u2, then Down again recovers displaced draft incl attachments.
    expect(stepTabHistory(tabId, "down")).toBe(true);
    expect(useApp.getState().tabs[tabId].draft).toBe("second prompt");
    expect(useApp.getState().tabs[tabId].attachments).toEqual([recalledAtt]);

    expect(stepTabHistory(tabId, "down")).toBe(true);
    expect(useApp.getState().tabs[tabId].draft).toBe(richDraft.draft);
    expect(useApp.getState().tabs[tabId].segments).toEqual(richDraft.segments);
    expect(useApp.getState().tabs[tabId].attachments).toEqual(richDraft.attachments);
    expect(useApp.getState().tabs[tabId].images).toEqual(richDraft.images);
    expect(useApp.getState().tabs[tabId].composerHistory).toBeNull();
  });

  it("keeps displaced draft recoverable via Down even when recalling the first message removes all history", async () => {
    useApp.getState().newChat("/path/to/workspace/proj-first");
    const tabId = useApp.getState().activeTabId!;
    const richDraft = createDraftWithAttachments();

    useApp.setState((state) => ({
      tabs: {
        ...state.tabs,
        [tabId]: {
          ...state.tabs[tabId],
          live: false,
          draft: richDraft.draft,
          segments: richDraft.segments,
          attachments: richDraft.attachments,
          images: richDraft.images,
          chat: {
            ...state.tabs[tabId].chat,
            status: "idle",
            items: [
              { kind: "user", id: "u1", text: "very first prompt", images: [] },
              { kind: "assistant", id: "a1", messageId: "m1", blocks: [{ kind: "text", text: "ok" }], streamed: false },
            ],
          },
        },
      },
    }));

    await useApp.getState().recallMessage(tabId, "u1");

    expect(useApp.getState().tabs[tabId].chat.items).toEqual([]);
    expect(useApp.getState().tabs[tabId].draft).toBe("very first prompt");

    // No prior prompts remain for Up, but Down still recovers exact displaced draft incl attachments.
    expect(stepTabHistory(tabId, "up")).toBe(false);
    expect(stepTabHistory(tabId, "down")).toBe(true);
    expect(useApp.getState().tabs[tabId].draft).toBe(richDraft.draft);
    expect(useApp.getState().tabs[tabId].attachments).toEqual(richDraft.attachments);
    expect(useApp.getState().tabs[tabId].images).toEqual(richDraft.images);
  });

  it("preserves existing draft when recall fails and clears history state on user edits", async () => {
    useApp.getState().newChat("/path/to/workspace/proj-codex");
    const tabId = useApp.getState().activeTabId!;
    const richDraft = createDraftWithAttachments();

    useApp.setState((state) => ({
      tabs: {
        ...state.tabs,
        [tabId]: {
          ...state.tabs[tabId],
          harness: "codex",
          live: true,
          draft: richDraft.draft,
          segments: richDraft.segments,
          attachments: richDraft.attachments,
          images: richDraft.images,
          chat: {
            ...state.tabs[tabId].chat,
            harness: "codex",
            status: "idle",
            sessionId: "codex-sess",
            items: [
              { kind: "user", id: "u1", text: "codex prompt", images: [], codexRevertId: "rev-1" },
            ],
          },
        },
      },
    }));

    vi.spyOn(mockBridge, "codexRevert").mockRejectedValue(new Error("revert failed"));
    await useApp.getState().recallMessage(tabId, "u1");

    // Failed recall must not clobber draft, bump focus sequence, or create a displaced history entry.
    expect(useApp.getState().tabs[tabId].draft).toBe(richDraft.draft);
    expect(useApp.getState().tabs[tabId].attachments).toEqual(richDraft.attachments);
    expect(useApp.getState().tabs[tabId].composerFocusSeq ?? 0).toBe(0);
    expect(useApp.getState().tabs[tabId].composerHistory ?? null).toBeNull();

    // Entering history and editing clears composerHistory cleanly.
    expect(stepTabHistory(tabId, "up")).toBe(true);
    expect(useApp.getState().tabs[tabId].composerHistory).not.toBeNull();
    useApp.getState().setDraftSegments([{ type: "text", text: "edited prompt" }]);
    expect(useApp.getState().tabs[tabId].composerHistory).toBeNull();
  });

  it("hydrates an attachment inside savedDraft if hydration completes while browsing history", async () => {
    useApp.getState().newChat("/path/to/workspace/proj-hydrate");
    const tabId = useApp.getState().activeTabId!;
    const pendingImg: AttachmentItem = {
      id: "pending-img",
      kind: "image",
      index: 1,
      name: "pic.png",
      path: "/path/to/workspace/pic.png",
    };

    useApp.setState((state) => ({
      tabs: {
        ...state.tabs,
        [tabId]: {
          ...state.tabs[tabId],
          draft: "check pic",
          segments: [{ type: "text", text: "check pic" }],
          attachments: [pendingImg],
          images: [],
          chat: {
            ...state.tabs[tabId].chat,
            items: [{ kind: "user", id: "u1", text: "earlier", images: [] }],
          },
        },
      },
    }));

    vi.spyOn(mockBridge, "inspectFile").mockResolvedValue({
      name: "pic.png",
      path: "/path/to/workspace/pic.png",
      size: 1234,
      fileKind: "image",
      isImage: true,
      mediaType: "image/png",
    });
    vi.spyOn(mockBridge, "readImageFile").mockResolvedValue({
      name: "pic.png",
      mediaType: "image/png",
      data: "HYDRATED_BYTES",
    });

    // Step up into history before hydration completes.
    expect(stepTabHistory(tabId, "up")).toBe(true);
    expect(useApp.getState().tabs[tabId].attachments).toEqual([]);

    await useApp.getState().hydrateAttachment(tabId, "pending-img", "/path/to/workspace/pic.png");

    // Step down: restored draft has the hydrated image bytes and metadata.
    expect(stepTabHistory(tabId, "down")).toBe(true);
    expect(useApp.getState().tabs[tabId].attachments[0]).toMatchObject({
      id: "pending-img",
      size: 1234,
      mediaType: "image/png",
      data: "HYDRATED_BYTES",
    });
    expect(useApp.getState().tabs[tabId].images).toEqual([
      { id: "pending-img", mediaType: "image/png", data: "HYDRATED_BYTES" },
    ]);
  });

  it("inserts multiple quote segments into draft with focus bumps and restores quotes on history recall", async () => {
    useApp.getState().newChat("/path/to/workspace/proj-quotes");
    const tabId = useApp.getState().activeTabId!;

    useApp.getState().insertQuoteIntoDraft("  第一条引用  ", tabId);
    const afterFirst = useApp.getState().tabs[tabId];
    expect(afterFirst.segments).toHaveLength(2);
    expect(afterFirst.segments[0]).toMatchObject({ type: "quote", text: "第一条引用" });
    expect(afterFirst.segments[1]).toEqual({ type: "text", text: " " });
    expect(afterFirst.draft).toBe("> 第一条引用");
    expect(afterFirst.composerFocusSeq).toBe(1);

    useApp.getState().setDraftSegments([
      afterFirst.segments[0],
      { type: "text", text: " 保持默认" },
    ]);
    useApp.getState().insertQuoteIntoDraft("第二条引用", tabId);
    const afterSecond = useApp.getState().tabs[tabId];
    expect(afterSecond.segments).toMatchObject([
      { type: "quote", text: "第一条引用" },
      { type: "text", text: " 保持默认" },
      { type: "quote", text: "第二条引用" },
      { type: "text", text: " " },
    ]);
    expect(afterSecond.draft).toBe("> 第一条引用\n\n保持默认\n\n> 第二条引用");
    expect(afterSecond.composerFocusSeq).toBe(2);

    // Recalling a reloaded history message (without saved segments) parses Markdown quotes back into quote segments
    useApp.setState((state) => ({
      tabs: {
        ...state.tabs,
        [tabId]: {
          ...state.tabs[tabId],
          draft: "",
          segments: [],
          chat: {
            ...state.tabs[tabId].chat,
            items: [
              { kind: "user", id: "u-hist-quote", text: "> 原文一\n\n回复一\n\n> 原文二\n\n回复二", images: [] },
            ],
          },
        },
      },
    }));
    await useApp.getState().recallMessage(tabId, "u-hist-quote");
    expect(useApp.getState().tabs[tabId].segments).toEqual([
      { type: "quote", id: "parsed-quote-1", text: "原文一" },
      { type: "text", text: "回复一" },
      { type: "quote", id: "parsed-quote-2", text: "原文二" },
      { type: "text", text: "回复二" },
    ]);
  });

  it("registers video preview URLs when adding file paths or hydrating video attachments", async () => {
    useApp.getState().newChat("/path/to/workspace/proj-video");
    const tabId = useApp.getState().activeTabId!;

    vi.spyOn(mockBridge, "inspectFile").mockResolvedValue({
      name: "demo.mp4",
      path: "/path/to/workspace/demo.mp4",
      size: 65536,
      fileKind: "video",
      isImage: false,
      mediaType: "video/mp4",
    });
    vi.spyOn(mockBridge, "registerMediaFile").mockResolvedValue({
      url: "helm-media://localhost/video-token",
      mediaType: "video/mp4",
      size: 65536,
      name: "demo.mp4",
    });

    await useApp.getState().addFilePaths(["/path/to/workspace/demo.mp4"]);
    expect(useApp.getState().tabs[tabId].attachments[0]).toMatchObject({
      kind: "video",
      name: "demo.mp4",
      mediaType: "video/mp4",
      previewUrl: "helm-media://localhost/video-token",
    });

    useApp.getState().addAttachments([
      {
        id: "pending-video",
        kind: "video",
        index: 2,
        name: "clip.mov",
        path: "/path/to/workspace/clip.mov",
      },
    ]);
    await useApp.getState().hydrateAttachment(tabId, "pending-video", "/path/to/workspace/clip.mov");
    expect(useApp.getState().tabs[tabId].attachments.find((a) => a.id === "pending-video")).toMatchObject({
      kind: "video",
      previewUrl: "helm-media://localhost/video-token",
      mediaType: "video/mp4",
    });
  });

  it("supports Up/Down prompt history with half-typed drafts, quotes, and attachments in Side Chat and restores undo snapshots", async () => {
    useApp.getState().newChat("/path/to/workspace/proj-side-hist");
    const tabId = useApp.getState().activeTabId!;
    useApp.setState((state) => ({
      tabs: {
        ...state.tabs,
        [tabId]: {
          ...state.tabs[tabId],
          harness: "claude",
          live: true,
        },
      },
    }));

    const threadId = useApp.getState().createSideChatThread(tabId)!;
    expect(threadId).toBeTruthy();

    const sideImg: AttachmentItem = {
      id: "side-img-1",
      kind: "image",
      index: 1,
      name: "ui.png",
      mediaType: "image/png",
      data: "SIDE_IMG_DATA",
    };

    useApp.setState((state) => ({
      sideChats: {
        ...state.sideChats,
        [tabId]: {
          ...state.sideChats[tabId],
          threads: state.sideChats[tabId].threads.map((t) =>
            t.id === threadId
              ? {
                  ...t,
                  draft: "侧边栏打了一半的句子",
                  quotes: [{ id: "sq-1", text: "选中代码片段" }],
                  attachments: [sideImg],
                  chat: {
                    ...t.chat,
                    items: [
                      { kind: "user", id: "su-1", text: "第一条侧边提问", images: [] },
                      { kind: "user", id: "su-2", text: "第二条侧边提问", images: [] },
                    ],
                  },
                }
              : t,
          ),
        },
      },
    }));

    const stepSide = (direction: "up" | "down"): boolean => {
      const thread = useApp
        .getState()
        .sideChats[tabId].threads.find((t) => t.id === threadId)!;
      const history = collectPromptHistory(thread.chat.items);
      const current: SideChatDraftSnapshot = {
        draft: thread.draft,
        attachments: thread.attachments ?? [],
        quotes: thread.quotes ?? [],
      };
      const next = stepSideChatHistory(history, thread.sideChatHistory ?? null, current, direction);
      if (!next) return false;
      useApp.getState().applySideChatHistory(next.draft, next.history, tabId, threadId);
      return true;
    };

    // Up enters history from half-typed Side Chat sentence and hides unsent quotes & attachments
    expect(stepSide("up")).toBe(true);
    let thread = useApp.getState().sideChats[tabId].threads.find((t) => t.id === threadId)!;
    expect(thread.draft).toBe("第二条侧边提问");
    expect(thread.quotes).toEqual([]);
    expect(thread.attachments).toEqual([]);

    expect(stepSide("up")).toBe(true);
    thread = useApp.getState().sideChats[tabId].threads.find((t) => t.id === threadId)!;
    expect(thread.draft).toBe("第一条侧边提问");

    // Down twice restores the exact half-typed sentence, quotes, and hydrated image attachment
    expect(stepSide("down")).toBe(true);
    expect(stepSide("down")).toBe(true);
    thread = useApp.getState().sideChats[tabId].threads.find((t) => t.id === threadId)!;
    expect(thread.draft).toBe("侧边栏打了一半的句子");
    expect(thread.quotes).toEqual([{ id: "sq-1", text: "选中代码片段" }]);
    expect(thread.attachments).toEqual([sideImg]);
    expect(thread.sideChatHistory).toBeNull();

    // Undo snapshot application restores main & side composer attachments with hydrated data intact
    useApp.getState().applySideChatUndoSnapshot(
      { draft: "撤回半句", attachments: [], quotes: [] },
      tabId,
      threadId,
    );
    expect(
      useApp.getState().sideChats[tabId].threads.find((t) => t.id === threadId)?.draft,
    ).toBe("撤回半句");

    useApp.getState().applySideChatUndoSnapshot(
      {
        draft: "侧边栏打了一半的句子",
        attachments: [{ id: "side-img-1", kind: "image", index: 1, name: "ui.png" }],
        quotes: [{ id: "sq-1", text: "选中代码片段" }],
      },
      tabId,
      threadId,
    );
    thread = useApp.getState().sideChats[tabId].threads.find((t) => t.id === threadId)!;
    expect(thread.draft).toBe("侧边栏打了一半的句子");
    expect(thread.attachments?.[0].data).toBe("SIDE_IMG_DATA");
  });
});
