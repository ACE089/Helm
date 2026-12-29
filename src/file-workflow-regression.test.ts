import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "./bridge/mock";
import type { Bridge } from "./bridge/types";
import type { Item } from "./chat/types";
import { createChatState } from "./chat/reducer";
import { resolveQueuedItemAttachments, type AttachmentItem } from "./chat/composer-model";
import {
  clearRightTabDraftTracking,
  registerFileDraftGuard,
  syncDirtyPathsForRightTab,
  type FileDraftGuard,
} from "./ui/file-draft-registry";
import { editDiffDraft, tabDiffDrafts } from "./git/diff-drafts";
import { useApp } from "./app-store";
import { handleSentFile } from "./ui/UserMessageAttachments";
import { quickOpenContext } from "./ui/FilePicker";
import { readTasks } from "./tasks";

const mockBridge = createMockBridge("default");

vi.mock("./bridge", () => ({
  bridge: new Proxy({} as Bridge, {
    get(_target, property) {
      return mockBridge[property as keyof Bridge];
    },
  }),
}));

const confirmMock = vi.fn<(message?: string) => boolean>();

beforeAll(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("window", {
    location: { search: "" },
    matchMedia: () => ({ matches: false }),
    confirm: confirmMock,
  });
  vi.stubGlobal("document", { visibilityState: "hidden", documentElement: { dataset: {} } });
});

beforeEach(() => {
  vi.restoreAllMocks();
  confirmMock.mockReset();
  useApp.getState().dismissToast();
});

afterAll(() => {
  useApp.getState().dismissToast();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function createClaudeTab(sessionId: string, items: Item[] = []): string {
  useApp.getState().newChat("/path/to/workspace");
  const tabId = useApp.getState().activeTabId!;
  useApp.setState((state) => ({
    tabs: {
      ...state.tabs,
      [tabId]: {
        ...state.tabs[tabId],
        harness: "claude",
        live: false,
        draft: "",
        attachments: [],
        images: [],
        chat: {
          ...createChatState({ cwd: "/path/to/workspace", harness: "claude", sessionId, status: "idle" }),
          items,
        },
      },
    },
  }));
  return tabId;
}

function docAttachment(id: string, fileName: string): AttachmentItem {
  return {
    id,
    kind: "doc",
    index: 1,
    name: fileName,
    path: `docs/${fileName}`,
  };
}

it("rejects oversized UTF-8 writes in browser preview without replacing the file", async () => {
  const cwd = "/path/to/workspace";
  const file = "README.md";
  const original = await mockBridge.readWorkspaceFile(cwd, file);
  await expect(mockBridge.writeWorkspaceFile!(cwd, file, "中".repeat(750_000), original.stamp))
    .rejects.toMatchObject({ code: "bad_request" });
  expect(await mockBridge.readWorkspaceFile(cwd, file)).toEqual(original);
});

describe("B01 close guards protect unsaved file drafts across all close entries", () => {
  function setupFilesPanel(paths: string[], dirtyPaths: string[]) {
    const tabId = createClaudeTab("sess-files");
    useApp.getState().openFilesTab(tabId);
    const rightTabId = useApp.getState().rightPanels[tabId]!.activeId;
    useApp.setState((state) => {
      const panel = state.rightPanels[tabId]!;
      return {
        rightPanels: {
          ...state.rightPanels,
          [tabId]: {
            ...panel,
            tabs: panel.tabs.map((rt) =>
              rt.id === rightTabId
                ? {
                    ...rt,
                    fileTabs: paths.map((path) => ({ path })),
                    fileRevealRequest: paths[0]
                      ? { path: paths[0], fromHistory: true, seq: 1 }
                      : null,
                  }
                : rt,
            ),
          },
        },
      };
    });
    const discardDrafts = vi.fn();
    const guard: FileDraftGuard = {
      getDirtyPaths: () => dirtyPaths.slice(),
      discardDrafts,
    };
    const unregister = registerFileDraftGuard(rightTabId, guard);
    return { tabId, rightTabId, discardDrafts, unregister };
  }

  it("protects hidden working diff drafts when closing Review", () => {
    const tabId = createClaudeTab("sess-review");
    useApp.getState().openReviewTab(tabId);
    const rightTabId = useApp.getState().rightPanels[tabId]!.activeId;
    for (const path of ["a.ts", "repo-b/a.ts"]) {
      editDiffDraft({
        tabId, cwd: "/path/to/workspace", repoRelPath: path.includes("/") ? "repo-b" : ".",
        file: { path: "a.ts", workspaceRelPath: path, status: "modified", staged: false, oldPath: null, additions: 1, deletions: 1 },
      }, { baseText: "", stamp: "base", eol: "\n" }, { fullText: "pending", hunks: [] });
    }
    confirmMock.mockReturnValueOnce(false);
    useApp.getState().closeRightTab(rightTabId, tabId);
    expect(tabDiffDrafts(tabId)).toHaveLength(2);
    expect(useApp.getState().rightPanels[tabId].activeId).toBe(rightTabId);
    confirmMock.mockReturnValueOnce(true);
    useApp.getState().closeRightTab(rightTabId, tabId);
    expect(tabDiffDrafts(tabId)).toEqual([]);
  });

  it("closeRightTab blocks cancellation and discards drafts only after confirmation", () => {
    const { tabId, rightTabId, discardDrafts, unregister } = setupFilesPanel(
      ["a.ts", "b.ts"],
      ["a.ts", "b.ts"],
    );
    try {
      confirmMock.mockReturnValueOnce(false);
      useApp.getState().closeRightTab(rightTabId, tabId);
      expect(useApp.getState().rightPanels[tabId]!.tabs.some((t) => t.id === rightTabId)).toBe(true);
      expect(discardDrafts).not.toHaveBeenCalled();

      confirmMock.mockReturnValueOnce(true);
      useApp.getState().closeRightTab(rightTabId, tabId);
      expect(useApp.getState().rightPanels[tabId]!.tabs.some((t) => t.id === rightTabId)).toBe(false);
      expect(discardDrafts).toHaveBeenCalledTimes(1);
      expect(discardDrafts.mock.calls[0][0]).toEqual(["a.ts", "b.ts"]);
      expect(String(confirmMock.mock.calls[0][0])).toContain("2");
    } finally {
      unregister();
    }
  });

  it("closeFileTab checks dirty guard and closes without confirm when clean", () => {
    const { tabId, rightTabId, discardDrafts, unregister } = setupFilesPanel(
      ["a.ts", "b.ts"],
      ["a.ts"],
    );
    try {
      confirmMock.mockReturnValueOnce(false);
      useApp.getState().closeFileTab(tabId, "a.ts");
      let rt = useApp.getState().rightPanels[tabId]!.tabs.find((t) => t.id === rightTabId)!;
      expect(rt.fileTabs).toHaveLength(2);
      expect(discardDrafts).not.toHaveBeenCalled();

      confirmMock.mockReturnValueOnce(true);
      useApp.getState().closeFileTab(tabId, "a.ts");
      rt = useApp.getState().rightPanels[tabId]!.tabs.find((t) => t.id === rightTabId)!;
      expect(rt.fileTabs?.map((f) => f.path)).toEqual(["b.ts"]);
      expect(rt.fileRevealRequest?.path).toBe("b.ts");
      expect(discardDrafts).toHaveBeenCalledWith(["a.ts"]);

      confirmMock.mockClear();
      useApp.getState().closeFileTab(tabId, "b.ts");
      expect(confirmMock).not.toHaveBeenCalled();
      rt = useApp.getState().rightPanels[tabId]!.tabs.find((t) => t.id === rightTabId)!;
      expect(rt.fileTabs).toHaveLength(0);
    } finally {
      unregister();
    }
  });
  it("protects unsaved drafts in hidden tabs when deleting a session or worktree space", async () => {
    const { tabId, rightTabId, unregister } = setupFilesPanel(["src/a.ts"], ["src/a.ts"]);
    syncDirtyPathsForRightTab(rightTabId, ["src/a.ts"]);
    // Simulate React <Activity mode="hidden"> running effect cleanup while tab is inactive.
    unregister();

    useApp.setState((state) => ({
      workspace: {
        ...state.workspace,
        archivedIds: [...state.workspace.archivedIds, tabId],
      },
    }));

    confirmMock.mockReturnValue(false);
    const deletedCancelled = await useApp.getState().deleteArchivedSession(tabId);
    expect(deletedCancelled).toBe(false);
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(useApp.getState().tabs[tabId]).toBeDefined();

    const removeSpy = vi.spyOn(mockBridge, "worktreeRemove").mockResolvedValue({ removedDir: true, warnings: [] });
    await useApp.getState().removeWorktreeSpace(
      {
        name: "wt-1",
        path: "/path/to/workspace",
        parentCwd: "/path/to",
        branch: "wt/test",
        repos: [],
        createdAtMs: 1,
      },
      { deleteBranch: false, force: false },
    );
    expect(confirmMock).toHaveBeenCalledTimes(2);
    expect(removeSpy).not.toHaveBeenCalled();

    confirmMock.mockReturnValue(true);
    const deletedConfirmed = await useApp.getState().deleteArchivedSession(tabId);
    expect(deletedConfirmed).toBe(true);
    expect(useApp.getState().tabs[tabId]).toBeUndefined();
    clearRightTabDraftTracking(rightTabId);
  });
});

describe("B09 / R04 Claude recall failure handling and tail-safe turn index", () => {
  const sampleItems: Item[] = [
    { kind: "user", id: "u1", text: "first question", images: [], uuid: "uuid-u1" },
    { kind: "assistant", id: "a1", messageId: "m1", blocks: [{ kind: "text", text: "ans1" }], streamed: false },
    { kind: "user", id: "u2", text: "second question", images: [], uuid: "uuid-u2" },
    { kind: "assistant", id: "a2", messageId: "m2", blocks: [{ kind: "text", text: "ans2" }], streamed: false },
  ];

  it("keeps messages, draft and sessionId and shows error toast when rewindSession rejects", async () => {
    const tabId = createClaudeTab("sess-orig", sampleItems);
    useApp.setState((state) => ({
      tabs: {
        ...state.tabs,
        [tabId]: {
          ...state.tabs[tabId],
          draft: "unsent composer text",
          chat: { ...state.tabs[tabId].chat, sessionId: "sess-orig" },
        },
      },
    }));
    const rewindSpy = vi.spyOn(mockBridge, "rewindSession").mockRejectedValue(new Error("disk write failed"));

    await useApp.getState().recallMessage(tabId, "u2");

    const tab = useApp.getState().tabs[tabId];
    expect(rewindSpy).toHaveBeenCalledTimes(1);
    expect(tab.chat.items.map((i) => i.id)).toEqual(["u1", "a1", "u2", "a2"]);
    expect(tab.chat.sessionId).toBe("sess-orig");
    expect(tab.draft).toBe("unsent composer text");
    expect(useApp.getState().recallingTabs[tabId]).toBeUndefined();
    expect(useApp.getState().toast?.level).toBe("error");
    expect(useApp.getState().toast?.text).toContain("disk write failed");
  });

  it("passes turns-from-end index so truncated tails with missing uuids rewind accurately", async () => {
    const tailItems: Item[] = [
      { kind: "user", id: "u-tail-1", text: "tail q1", images: [] },
      { kind: "assistant", id: "a-tail-1", messageId: "m-t1", blocks: [{ kind: "text", text: "r1" }], streamed: false },
      { kind: "user", id: "u-tail-2", text: "tail q2", images: [] },
      { kind: "assistant", id: "a-tail-2", messageId: "m-t2", blocks: [{ kind: "text", text: "r2" }], streamed: false },
      { kind: "user", id: "u-tail-3", text: "tail q3", images: [] },
      { kind: "assistant", id: "a-tail-3", messageId: "m-t3", blocks: [{ kind: "text", text: "r3" }], streamed: false },
    ];
    const tabId = createClaudeTab("sess-tail", tailItems);
    let captured: unknown[] = [];
    vi.spyOn(mockBridge, "rewindSession").mockImplementation(async (...args) => {
      captured = args;
      return { sessionId: "sess-rewound", path: null };
    });

    await useApp.getState().recallMessage(tabId, "u-tail-2");

    expect(captured).toEqual(["sess-tail", null, 1, 1]);
    const tab = useApp.getState().tabs[tabId];
    expect(tab.chat.items.map((i) => i.id)).toEqual(["u-tail-1", "a-tail-1"]);
    expect(tab.draft).toBe("tail q2");
    expect(tab.chat.sessionId).toBe("sess-rewound");
  });
});

describe("B10 queued message stable IDs keep text and attachments attached to the right item", () => {
  it("ignores stale edit commits after an identically empty-text message is dequeued", () => {
    const tabId = createClaudeTab("sess-q1");
    const attA = docAttachment("att-a", "a.md");
    const attB = docAttachment("att-b", "b.md");

    useApp.getState().enqueuePrompt("", tabId, undefined, [attA]);
    useApp.getState().enqueuePrompt("", tabId, undefined, [attB]);

    const idsBefore = useApp.getState().tabs[tabId].task?.queuedIds;
    expect(idsBefore).toHaveLength(2);
    expect(idsBefore![0]).not.toBe(idsBefore![1]);
    expect(useApp.getState().tabs[tabId].queuedPrompts).toEqual(["", ""]);

    useApp.getState().removeQueuedPrompt(0, tabId);
    let task = useApp.getState().tabs[tabId].task;
    expect(task?.queuedIds).toEqual([idsBefore![1]]);
    expect(resolveQueuedItemAttachments(task, 0).map((a) => a.id)).toEqual(["att-b"]);

    useApp.getState().updateQueuedPrompt(0, "", tabId, undefined, [attA], idsBefore![0]);
    const after = useApp.getState().tabs[tabId];
    expect(after.queuedPrompts).toEqual([""]);
    expect(after.task?.queuedIds).toEqual([idsBefore![1]]);
    expect(resolveQueuedItemAttachments(after.task, 0).map((a) => a.id)).toEqual(["att-b"]);
  });

  it("updates the item matching expected id even when its index shifted, not a same-text neighbor", () => {
    const tabId = createClaudeTab("sess-q2");
    const attA = docAttachment("att-a2", "a2.md");
    const attB = docAttachment("att-b2", "b2.md");
    const attB2 = docAttachment("att-b2-new", "b2-new.md");

    useApp.getState().enqueuePrompt("same prompt", tabId, undefined, [attA]);
    useApp.getState().enqueuePrompt("same prompt", tabId, undefined, [attB]);
    const ids = useApp.getState().tabs[tabId].task?.queuedIds!;

    useApp.getState().updateQueuedPrompt(0, "edited second", tabId, undefined, [attB2], ids[1]);

    const tab = useApp.getState().tabs[tabId];
    expect(tab.queuedPrompts).toEqual(["same prompt", "edited second"]);
    expect(resolveQueuedItemAttachments(tab.task, 0).map((a) => a.id)).toEqual(["att-a2"]);
    expect(resolveQueuedItemAttachments(tab.task, 1).map((a) => a.id)).toEqual(["att-b2-new"]);

    useApp.getState().removeQueuedPrompt(0, tabId);
    useApp.getState().updateQueuedPrompt(9, "moved again", tabId, undefined, [attB], ids[1]);
    const afterRemove = useApp.getState().tabs[tabId];
    expect(afterRemove.queuedPrompts).toEqual(["moved again"]);
    expect(afterRemove.task?.queuedIds).toEqual([ids[1]]);
  });

  it("keeps parallel queue arrays aligned when an edit removes a row or queue is cleared", () => {
    const tabId = createClaudeTab("sess-q3");
    const attA = docAttachment("att-a3", "a3.md");
    const attB = docAttachment("att-b3", "b3.md");

    useApp.getState().enqueuePrompt("", tabId, undefined, [attA]);
    useApp.getState().enqueuePrompt("", tabId, undefined, [attB]);
    const ids = useApp.getState().tabs[tabId].task?.queuedIds!;

    useApp.getState().updateQueuedPrompt(0, "", tabId, undefined, [], ids[0]);
    let task = useApp.getState().tabs[tabId].task;
    expect(useApp.getState().tabs[tabId].queuedPrompts).toEqual([""]);
    expect(task?.queuedIds).toEqual([ids[1]]);
    expect(task?.queuedAttachments?.map((list) => list.map((a) => a.id))).toEqual([["att-b3"]]);
    expect(task?.queuedImages ?? []).toHaveLength(0);
    expect(task?.queuedAt).toHaveLength(1);

    useApp.getState().clearQueuedPrompts(tabId);
    task = useApp.getState().tabs[tabId].task;
    expect(useApp.getState().tabs[tabId].queuedPrompts).toEqual([]);
    expect(task?.queuedIds ?? []).toHaveLength(0);
    expect(task?.queuedAt ?? []).toHaveLength(0);
  });

  it("sendQueuedNow resolves shifted item by expectedQueueId even when old index is out of bounds", async () => {
    const tabId = createClaudeTab("sess-q4");
    useApp.setState((state) => ({
      guardEnabled: false,
      localClaudeBin: "/path/to/claude",
      tabs: {
        ...state.tabs,
        [tabId]: {
          ...state.tabs[tabId],
          harness: "claude",
          live: true,
        },
      },
    }));
    const steerSpy = vi.spyOn(useApp.getState(), "steerPrompt").mockResolvedValue();

    useApp.getState().enqueuePrompt("first", tabId);
    useApp.getState().enqueuePrompt("second", tabId);
    const ids = useApp.getState().tabs[tabId].task?.queuedIds!;

    // First item leaves queue before user click for old index 1 reaches sendQueuedNow.
    useApp.getState().removeQueuedPrompt(0, tabId, ids[0]);
    expect(useApp.getState().tabs[tabId].queuedPrompts).toEqual(["second"]);

    await useApp.getState().sendQueuedNow(1, tabId, ids[1]);
    expect(steerSpy).toHaveBeenCalledTimes(1);
    expect(steerSpy.mock.calls[0]?.[0]).toBe("second");
    expect(useApp.getState().tabs[tabId].queuedPrompts).toEqual([]);
  });
});


describe("chat file and queue workflows", () => {
  it.each(["src", "repo-b/src"])("previews only the exact file in %s and retains pinned tabs", async (dir) => {
    const cwd = "/path/to/workspace";
    const tabId = createClaudeTab("attachments");
    const original = await mockBridge.readWorkspaceFile(cwd, "README.md");
    const read = vi.spyOn(mockBridge, "readWorkspaceFile").mockImplementation(async (_, path) => ({ ...original, path }));
    const search = vi.spyOn(mockBridge, "searchWorkspaceFiles");
    const file = (name: string): AttachmentItem => ({
      id: name, kind: "code", index: 1, name, path: cwd + "/" + dir + "/" + name,
    });
    const paths = () => useApp.getState().rightPanels[tabId].tabs.find(t => t.kind === "files")?.fileTabs?.map(f => f.path);
    await handleSentFile(file("one.ts"), { tabId, cwd }, "open");
    expect(read).toHaveBeenCalledWith(cwd, dir + "/one.ts");
    await handleSentFile(file("two.ts"), { tabId, cwd }, "open");
    expect(paths()).toEqual([dir + "/two.ts"]);
    await handleSentFile(file("three.ts"), { tabId, cwd }, "new");
    expect(paths()).toEqual([dir + "/two.ts", dir + "/three.ts"]);
    await handleSentFile(file("two.ts"), { tabId, cwd }, "attach");
    expect(useApp.getState().tabs[tabId].attachments[0].path).toBe(file("two.ts").path);
    useApp.getState().openSideChat(tabId);
    const threadId = useApp.getState().sideChats[tabId].activeId;
    await handleSentFile(file("one.ts"), { tabId, threadId, cwd }, "attach");
    const side = useApp.getState().sideChats[tabId].threads.find(t => t.id === threadId);
    expect(side?.attachments?.[0].path).toBe(file("one.ts").path);
    expect(useApp.getState().tabs[tabId].attachments).toHaveLength(1);
    read.mockRejectedValueOnce(new Error("missing"));
    await handleSentFile(file("gone.ts"), { tabId, cwd }, "open");
    expect(useApp.getState().toast?.text).toContain("gone.ts");
    expect(search).not.toHaveBeenCalled();
    expect(paths()).toHaveLength(2);
  });

  it("keeps columns in navigation and ranks the current session separately from tool reads", async () => {
    const tabId = createClaudeTab("quick-open", [{
      kind: "assistant", id: "a", messageId: "m", streamed: false, blocks: [
        { kind: "tool", id: "edit", name: "Edit", inputJson: "", childCount: 0, input: { file_path: "src/changed.ts" }, status: "done" },
        { kind: "tool", id: "acp-edit", name: "replace_file_content", inputJson: "", childCount: 0, input: { TargetFile: "src/acp-changed.ts" }, status: "done" },
        { kind: "tool", id: "read", name: "Read", inputJson: "", childCount: 0, input: { file_path: "src/read.ts" }, status: "done" },
      ],
    }]);
    const state = useApp.getState;
    for (const column of [4, 15]) {
      await state().openFileInWorkbench("src/App.tsx", { tabId, knownRelative: true, line: 120, column });
    }
    expect(state().fileNavHistories[tabId].entries.map(entry => entry.column)).toEqual([4, 15]);
    expect(quickOpenContext(tabId, "/path/to/workspace")).toEqual({
      recent: ["src/App.tsx"], changed: ["src/acp-changed.ts", "src/changed.ts"],
    });
    state().navigateFileHistory(-1, tabId);
    expect(state().rightPanels[tabId].tabs[0].fileRevealRequest).toMatchObject({ line: 120, column: 4 });
  });

  it("undoes removal between identical prompts after another is queued, keeping files and images aligned", () => {
    const tabId = createClaudeTab("undo");
    const state = useApp.getState;
    const image = { id: "image", mediaType: "image/png", data: "AAAA" };
    state().enqueuePrompt("same", tabId);
    state().enqueuePrompt("same", tabId, [image]);
    state().enqueuePrompt("same", tabId, undefined, [docAttachment("doc", "a.md")]);
    const ids = state().tabs[tabId].task!.queuedIds!;
    state().removeQueuedPrompt(1, tabId, ids[1]);
    const undo = state().toast!.action!;
    state().enqueuePrompt("last", tabId);
    undo.run();
    undo.run();
    const tab = state().tabs[tabId];
    expect(tab.queuedPrompts).toEqual(["same", "same", "same", "last"]);
    expect(tab.task?.queuedIds?.slice(0, 3)).toEqual(ids);
    expect(tab.task?.queuedImages?.[1]).toEqual([image]);
    expect(tab.task?.queuedAttachments?.[2][0].name).toBe("a.md");
    state().clearQueuedPrompts(tabId);
    state().toast!.action!.run();
    expect(state().tabs[tabId].task?.queuedIds).toEqual(tab.task?.queuedIds);
  });

  it("restores a side-only queue after removing its last row and closing the side chat", () => {
    const tabId = createClaudeTab("side-undo");
    const state = useApp.getState;
    state().openSideChat(tabId);
    const panel = state().sideChats[tabId];
    const thread = { ...panel.threads[0], queuedPrompts: ["later"], queuedIds: ["q1"],
      queuedAttachments: [[docAttachment("doc", "notes.md")]] };
    useApp.setState({ sideChats: { ...state().sideChats, [tabId]: { ...panel, threads: [thread] } } });
    expect(readTasks().find(t => t.id === tabId)?.sideQueues?.[0].queuedPrompts).toEqual(["later"]);
    state().removeSideChatQueuedPrompt(0, tabId, thread.id, "q1");
    state().toast!.action!.run();
    expect(state().sideChats[tabId].threads[0].queuedIds).toEqual(["q1"]);
    confirmMock.mockReturnValue(true);
    state().closeSideChatThread(thread.id, tabId);
    expect(state().sideChats[tabId].threads).toHaveLength(0);
    state().toast!.action!.run();
    const restored = state().sideChats[tabId].threads[0];
    expect(restored.queuedAttachments).toEqual(thread.queuedAttachments);
    expect(restored.queueHold).toBe("restored");
    expect(restored.live).toBe(false);
  });

  it("clears uncertain queue hold when removing the head row and restores it on undo", () => {
    const tabId = createClaudeTab("uncertain-head");
    const state = useApp.getState;
    state().enqueuePrompt("maybe sent", tabId);
    state().enqueuePrompt("follow-up", tabId);
    useApp.setState((s) => ({
      tabs: { ...s.tabs, [tabId]: { ...s.tabs[tabId], queueHold: "uncertain" } },
    }));
    const headId = state().tabs[tabId].task!.queuedIds![0];
    state().removeQueuedPrompt(0, tabId, headId);
    expect(state().tabs[tabId].queuedPrompts).toEqual(["follow-up"]);
    expect(state().tabs[tabId].queueHold).toBeUndefined();
    state().toast!.action!.run();
    expect(state().tabs[tabId].queuedPrompts).toEqual(["maybe sent", "follow-up"]);
    expect(state().tabs[tabId].queueHold).toBe("uncertain");
  });
});
