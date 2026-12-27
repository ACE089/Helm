import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkCodex } from "./codex";
import { createChatState } from "./chat/reducer";
import {
  DEFAULT_DRAFT_TTL_MS,
  DRAFTS_STORAGE_KEY,
  WORKSPACE_STATE_STORAGE_KEY,
  draftSessionKey,
  draftWelcomeKey,
  flushPendingPersistence,
  loadCommitDraft,
  loadMainDraft,
  loadSessionWorkspace,
  loadSideChatDraft,
  loadWorkspaceState,
  saveMainDraft,
  type StorageLike,
} from "./persistence";
import { loadWorkspaceMeta, saveWorkspaceMeta } from "./settings";
import { readTasks, TASK_STORAGE } from "./tasks";

const { mockBridge } = vi.hoisted(() => ({
  mockBridge: {
    initClaudeMode: vi.fn(),
    refreshGuard: vi.fn(),
    guardStatus: vi.fn(),
    checkCliVersion: vi.fn(),
    checkAuth: vi.fn(),
    localClaudeStatus: vi.fn(),
    listSessions: vi.fn(),
    listExtensions: vi.fn(),
    loadSession: vi.fn(),
    providerState: vi.fn(),
    refreshPlugins: vi.fn(),
    managePlugins: vi.fn(),
    harnessStatuses: vi.fn(),
    harnessStatus: vi.fn(),
    harnessUpdates: vi.fn(),
    acpListSessions: vi.fn(),
    codexHistory: vi.fn(),
    harnessModels: vi.fn(),
    readImageFile: vi.fn(),
    sendUserMessage: vi.fn(),
    startSession: vi.fn(),
    acpStart: vi.fn(),
    acpPrompt: vi.fn(),
    deleteSession: vi.fn(),
    onSessionEvent: vi.fn(),
    onGuardStatus: vi.fn(),
    onHarnessUpdateProgress: vi.fn(),
    onHarnessAuthChanged: vi.fn(),
    onFileDrop: vi.fn(),
    onFileDragState: vi.fn(),
    loadCompletedTasks: vi.fn(),
    saveCompletedTask: vi.fn(),
    translationCapabilities: vi.fn(),
  },
}));

vi.mock("./bridge", () => ({
  bridge: mockBridge,
}));

import {
  flushAppPersistenceForTest,
  getRestoredChatScroll,
  registerChatScrollSnapshot,
  registerFileViewerSnapshot,
  resetAppPersistenceForTest,
  useApp,
} from "./app-store";
import {
  hydrateCommitDrafts,
  readCommitDraft,
  resetCommitGenForTest,
  setCommitDraft,
  setCommitDraftCwd,
  startCommitGeneration,
} from "./git/commit-gen";

function createMemoryLocalStorage() {
  const data = new Map<string, string>();
  const storage: StorageLike & { clear: () => void; key: (i: number) => string | null; length: number } = {
    get length() {
      return data.size;
    },
    key: (i: number) => Array.from(data.keys())[i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v);
    },
    removeItem: (k: string) => {
      data.delete(k);
    },
    clear: () => {
      data.clear();
    },
  };
  return { data, storage };
}

let mem: ReturnType<typeof createMemoryLocalStorage>;

function resetStoreState() {
  resetAppPersistenceForTest();
  resetCommitGenForTest();
  const base = useApp.getState();
  useApp.setState({
    booted: false,
    activeTabId: null,
    tabs: {},
    sideChats: {},
    rightPanels: {},
    fileNavHistories: {},
    sessions: [],
    tasksOpen: false,
    settingsOpen: false,
    toast: null,
    welcomeTab: {
      ...base.welcomeTab,
      cwd: "",
      projectName: "",
      draft: "",
      segments: [],
      attachments: [],
      images: [],
      chat: createChatState({ cwd: "", harness: "claude" }),
    },
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  mem = createMemoryLocalStorage();
  vi.stubGlobal("localStorage", mem.storage);
  vi.stubGlobal("window", {
    location: { search: "" },
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  vi.stubGlobal("document", {
    documentElement: { dataset: {} },
    visibilityState: "visible",
    addEventListener: () => {},
    removeEventListener: () => {},
  });

  mockBridge.initClaudeMode.mockReset().mockResolvedValue(false);
  mockBridge.guardStatus.mockReset().mockResolvedValue({ reachable: false, canLaunch: false });
  mockBridge.localClaudeStatus.mockReset().mockResolvedValue({ installed: true, version: "1.0.0", loggedIn: true });
  mockBridge.checkAuth.mockReset().mockResolvedValue({ loggedIn: true });
  mockBridge.listSessions.mockReset().mockResolvedValue([]);
  mockBridge.listExtensions.mockReset().mockResolvedValue({ skills: [], plugins: [] });
  mockBridge.loadSession.mockReset().mockResolvedValue({
    sessionId: "sess-claude-1",
    cwd: "/path/to/workspace",
    messages: [],
  });
  mockBridge.providerState.mockReset().mockResolvedValue(null);
  mockBridge.managePlugins.mockReset().mockResolvedValue({ plugins: [] });
  mockBridge.harnessStatus.mockReset().mockImplementation(async (id: string) => ({
    id,
    installed: id === "codex",
    version: "1.0.0",
  }));
  mockBridge.harnessStatuses.mockReset().mockResolvedValue({});
  mockBridge.acpListSessions.mockReset().mockResolvedValue([]);
  mockBridge.codexHistory.mockReset().mockResolvedValue({ data: [], nextCursor: null });
  mockBridge.harnessModels.mockReset().mockResolvedValue([]);
  mockBridge.readImageFile.mockReset().mockResolvedValue({
    mediaType: "image/png",
    data: "REHYDRATED_BASE64",
    name: "shot.png",
  });
  mockBridge.startSession.mockReset().mockResolvedValue(true);
  mockBridge.sendUserMessage.mockReset().mockResolvedValue(undefined);
  mockBridge.acpStart.mockReset().mockResolvedValue(undefined);
  mockBridge.acpPrompt.mockReset().mockResolvedValue(undefined);
  mockBridge.deleteSession.mockReset().mockResolvedValue(true);
  mockBridge.onSessionEvent.mockReset().mockResolvedValue(() => {});
  mockBridge.onGuardStatus.mockReset().mockResolvedValue(() => {});
  mockBridge.onHarnessUpdateProgress.mockReset().mockResolvedValue(() => {});
  mockBridge.onHarnessAuthChanged.mockReset().mockResolvedValue(() => {});
  mockBridge.loadCompletedTasks.mockReset().mockResolvedValue([]);
  mockBridge.saveCompletedTask.mockReset().mockResolvedValue(undefined);
  resetStoreState();
});

afterEach(() => {
  resetAppPersistenceForTest();
  resetCommitGenForTest();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("persistence integration across simulated app restarts", () => {
  it("retires stale unread reminders on restart without losing summaries or queued messages", async () => {
    const saved = (id: string, harness = "claude") => ({
      id, sessionId: "session-" + id, harness, cwd: "/project", title: id,
      lastActiveAt: 100, unread: true, queuedPrompts: [],
      task: { completed: [{ at: 100, summary: "Done", turnIndex: 0 }] },
    });
    saveWorkspaceMeta({ ...loadWorkspaceMeta(), archivedIds: ["session-archived", "local"] });
    mem.storage.setItem(TASK_STORAGE, JSON.stringify([
      saved("archived", "codex"),
      { ...saved("local"), sessionId: undefined },
      saved("missing"),
      { ...saved("queued"), queuedPrompts: ["later"] },
      saved("available"),
    ]));
    mockBridge.listSessions.mockRejectedValueOnce(new Error("offline")).mockResolvedValue([{
      id: "session-available", path: "/project/available.jsonl", cwd: "/project", title: "available",
      projectName: "project", modifiedAtMs: 100,
    }]);
    vi.resetModules();
    const { useApp: restarted } = await import("./app-store");
    await restarted.getState().boot();
    expect(readTasks().map((t) => t.id)).toEqual(["missing", "queued", "available"]);
    await restarted.getState().refreshSessions();
    expect(Object.keys(restarted.getState().tabs)).toEqual(["queued", "available"]);
    expect(readTasks()).toMatchObject([
      { id: "queued", unread: false, queuedPrompts: ["later"] },
      { id: "available", unread: true },
    ]);
    expect(Object.keys(restarted.getState().completedTasks)).toHaveLength(5);
    expect(mockBridge.loadSession).not.toHaveBeenCalled();
    expect(mockBridge.acpStart).not.toHaveBeenCalled();
  });

  it("persists and restores main composer draft with quote, mention, file-backed image, strips clipboard image, and clears on send", async () => {
    const cwd = "/path/to/workspace";
    const sessionId = "sess-claude-1";
    const summary = {
      id: sessionId,
      path: `${cwd}/.sessions/1.jsonl`,
      cwd,
      projectName: "workspace",
      title: "Refactor parser",
      harness: "claude" as const,
      modifiedAtMs: Date.now(),
    };
    mockBridge.listSessions.mockResolvedValue([summary]);
    mockBridge.loadSession.mockResolvedValue({
      sessionId,
      cwd,
      messages: [],
    });

    await useApp.getState().openSession(summary);
    const tabId = useApp.getState().activeTabId!;

    useApp.setState((state) => ({
      tabs: {
        ...state.tabs,
        [tabId]: {
          ...state.tabs[tabId],
          draft: "Look at shot.png",
          segments: [
            { type: "quote", id: "q-1", text: "error line 42" },
            { type: "text", text: "Look at " },
            { type: "mention", attachmentId: "img-disk", label: "图片 1", path: `${cwd}/shot.png`, kind: "image" },
            { type: "mention", attachmentId: "img-clip", label: "图片 2", kind: "image" },
          ],
          attachments: [
            {
              id: "img-disk",
              kind: "image",
              index: 1,
              name: "shot.png",
              path: `${cwd}/shot.png`,
              mediaType: "image/png",
              data: "SECRET_RAW_BASE64_DISK",
            },
            {
              id: "img-clip",
              kind: "image",
              index: 2,
              name: "paste.png",
              mediaType: "image/png",
              data: "SECRET_RAW_BASE64_CLIPBOARD",
            },
          ],
        },
      },
    }));

    flushAppPersistenceForTest();

    // Ensure raw base64 is NEVER written to localStorage.
    const rawDrafts = mem.data.get(DRAFTS_STORAGE_KEY)!;
    expect(rawDrafts).not.toContain("SECRET_RAW_BASE64_DISK");
    expect(rawDrafts).not.toContain("SECRET_RAW_BASE64_CLIPBOARD");

    // Simulate app restart with same localStorage.
    resetStoreState();
    await useApp.getState().boot();

    const restoredTabId = useApp.getState().activeTabId!;
    expect(restoredTabId).toBeTruthy();
    const restoredTab = useApp.getState().tabs[restoredTabId];
    expect(restoredTab.chat.sessionId).toBe(sessionId);
    expect(restoredTab.draft).toBe("Look at shot.png");
    expect(restoredTab.attachments.map((a) => a.id)).toEqual(["img-disk"]);
    expect(restoredTab.segments.filter((s) => s.type === "quote")).toHaveLength(1);
    expect(restoredTab.segments.filter((s) => s.type === "mention").map((s) => s.attachmentId)).toEqual(["img-disk"]);
    expect(mockBridge.startSession).not.toHaveBeenCalled();

    // Flush image rehydration promise from bridge.readImageFile.
    await vi.runAllTimersAsync();
    const afterRehydrate = useApp.getState().tabs[restoredTabId];
    expect(afterRehydrate.attachments[0]?.data).toBe("REHYDRATED_BASE64");
    expect(mockBridge.readImageFile).toHaveBeenCalledWith(`${cwd}/shot.png`);

    // Sending clears the persisted draft immediately.
    useApp.setState((state) => ({
      tabs: {
        ...state.tabs,
        [restoredTabId]: {
          ...state.tabs[restoredTabId],
          draft: "",
          segments: [],
          attachments: [],
          images: [],
        },
      },
    }));
    expect(loadMainDraft(draftSessionKey("claude", sessionId))).toBeNull();
  });

  it("persists and restores side-chat drafts and quotes across restart and clears on close/clear", async () => {
    const cwd = "/path/to/workspace";
    const sessionId = "sess-side-1";
    const summary = {
      id: sessionId,
      path: `${cwd}/.sessions/side.jsonl`,
      cwd,
      projectName: "workspace",
      title: "Side chat test",
      harness: "claude" as const,
      modifiedAtMs: Date.now(),
    };
    mockBridge.listSessions.mockResolvedValue([summary]);
    mockBridge.loadSession.mockResolvedValue({ sessionId, cwd, messages: [] });

    await useApp.getState().openSession(summary);
    const tabId = useApp.getState().activeTabId!;

    useApp.getState().askInSideChat("Why is this slow?", tabId);
    const threadId = useApp.getState().sideChats[tabId].activeId;
    useApp.getState().setSideChatDraft("Check O(n^2) loop", tabId, threadId);
    flushAppPersistenceForTest();

    expect(loadSideChatDraft(draftSessionKey("claude", sessionId), threadId)).toMatchObject({
      draft: "Check O(n^2) loop",
    });

    // Simulate restart.
    resetStoreState();
    await useApp.getState().boot();
    await vi.runAllTimersAsync();
    for (let i = 0; i < 6; i += 1) await Promise.resolve();

    const restoredTabId = useApp.getState().activeTabId!;
    const restoredPanel = useApp.getState().sideChats[restoredTabId];
    expect(restoredPanel.threads).toHaveLength(1);
    expect(restoredPanel.threads[0].draft).toBe("Check O(n^2) loop");
    expect(restoredPanel.threads[0].quotes?.[0].text).toBe("Why is this slow?");

    // Clearing the side chat removes its persisted draft.
    useApp.getState().clearSideChat(restoredTabId, restoredPanel.threads[0].id);
    expect(loadSideChatDraft(draftSessionKey("claude", sessionId), restoredPanel.threads[0].id)).toBeNull();
  });

  it("persists single-repo and multi-repo Git commit drafts independently and clears on empty draft", () => {
    const singleCwd = "/path/to/single-repo";
    const multiCwd = "/path/to/multi-repo";

    setCommitDraftCwd("tab-single", singleCwd);
    setCommitDraft("tab-single", ".", "feat: single repo commit");

    setCommitDraftCwd("tab-multi", multiCwd);
    setCommitDraft("tab-multi", "services/a", "fix(a): bugfix");
    setCommitDraft("tab-multi", "services/b", "chore(b): cleanup");

    flushPendingPersistence();
    expect(loadCommitDraft(singleCwd, ".")?.message).toBe("feat: single repo commit");
    expect(loadCommitDraft(multiCwd, "services/a")?.message).toBe("fix(a): bugfix");
    expect(loadCommitDraft(multiCwd, "services/b")?.message).toBe("chore(b): cleanup");

    // Simulate restart with fresh commit-gen store.
    resetCommitGenForTest();
    hydrateCommitDrafts("tab-single-2", singleCwd);
    hydrateCommitDrafts("tab-multi-2", multiCwd);
    expect(readCommitDraft("tab-single-2", ".")).toBe("feat: single repo commit");
    expect(readCommitDraft("tab-multi-2", "services/a")).toBe("fix(a): bugfix");
    expect(readCommitDraft("tab-multi-2", "services/b")).toBe("chore(b): cleanup");

    // Clearing service a draft leaves service b untouched.
    setCommitDraft("tab-multi-2", "services/a", "");
    expect(loadCommitDraft(multiCwd, "services/a")).toBeNull();
    expect(loadCommitDraft(multiCwd, "services/b")?.message).toBe("chore(b): cleanup");
  });

  it("restores last active session, open file tabs with line/scrollTop, and chat scroll position without auto-starting ACP or paused queues", async () => {
    const cwd = "/path/to/workspace";
    const sessionId = "sess-codex-1";
    const summary = {
      id: sessionId,
      path: `${cwd}/.codex/1.jsonl`,
      cwd,
      projectName: "workspace",
      title: "Codex work",
      harness: "codex" as const,
      modifiedAtMs: Date.now(),
    };
    linkCodex([sessionId]);
    mockBridge.listSessions.mockResolvedValue([]);
    mockBridge.codexHistory.mockResolvedValue({
      data: [
        {
          id: sessionId,
          cwd,
          title: "Codex work",
          source: "Helm",
          modifiedAtMs: summary.modifiedAtMs,
        },
      ],
      nextCursor: null,
    });

    // Seed a live tab with open file tab, live viewer scrollTop, chat scrollTop, and a paused queued prompt.
    useApp.setState((state) => ({
      tabs: {
        "tab-live": {
          ...state.welcomeTab,
          id: "tab-live",
          harness: "codex",
          cwd,
          projectName: "workspace",
          title: "Codex work",
          queuedPrompts: ["Do not auto-send on restart"],
          task: { paused: true, restored: true },
          chat: createChatState({ cwd, sessionId, harness: "codex" }),
        },
      },
      activeTabId: "tab-live",
      rightPanels: {
        "tab-live": {
          open: true,
          fullscreen: false,
          fullscreenMainActive: false,
          activeId: "files-1",
          tabs: [
            {
              id: "files-1",
              kind: "files",
              title: "app.ts",
              fileRevealRequest: { path: "src/app.ts", line: 42, seq: 1 },
            },
          ],
        },
      },
      workspace: { ...state.workspace, rightPanelWidth: 520 },
    }));

    const unregFile = registerFileViewerSnapshot("files-1", () => ({
      path: "src/app.ts",
      line: 42,
      endLine: 48,
      scrollTop: 312,
    }));
    const unregChat = registerChatScrollSnapshot("tab-live", () => ({
      scrollTop: 940,
      chatAnchor: { index: 118, offset: -37 },
      atBottom: false,
    }));

    flushAppPersistenceForTest();
    unregFile();
    unregChat();

    expect(loadWorkspaceState().activeSession?.sessionId).toBe(sessionId);
    const savedSessionWs = loadSessionWorkspace(draftSessionKey("codex", sessionId))!;
    expect(savedSessionWs.rightPanelOpen).toBe(true);
    expect(savedSessionWs.rightPanelWidth).toBe(520);
    expect(savedSessionWs.chatScrollTop).toBe(940);
    expect(savedSessionWs.chatAtBottom).toBe(false);
    expect(savedSessionWs.fileTabs).toEqual([
      { path: "src/app.ts", line: 42, endLine: 48, scrollTop: 312 },
    ]);
    // Queued prompts stay isolated in TASK_STORAGE (not duplicated into workspace state).
    const savedTasks = JSON.parse(mem.data.get(TASK_STORAGE) ?? "[]");
    expect(savedTasks[0]?.queuedPrompts).toEqual(["Do not auto-send on restart"]);
    expect(mem.data.get(WORKSPACE_STATE_STORAGE_KEY)).not.toContain("Do not auto-send on restart");

    // Simulate restart.
    resetStoreState();
    await useApp.getState().boot();
    await vi.runAllTimersAsync();
    for (let i = 0; i < 6; i += 1) await Promise.resolve();

    const restoredTabId = useApp.getState().activeTabId!;
    expect(restoredTabId).toBeTruthy();
    const restoredTab = useApp.getState().tabs[restoredTabId];
    expect(restoredTab.harness).toBe("codex");
    expect(restoredTab.chat.sessionId).toBe(sessionId);
    expect(restoredTab.task?.paused).toBe(true);

    // Must NEVER auto-start live CLI processes or send queued prompts on boot.
    expect(mockBridge.acpStart).not.toHaveBeenCalled();
    expect(mockBridge.acpPrompt).not.toHaveBeenCalled();
    expect(mockBridge.startSession).not.toHaveBeenCalled();
    expect(mockBridge.sendUserMessage).not.toHaveBeenCalled();

    const rp = useApp.getState().rightPanels[restoredTabId];
    expect(rp.open).toBe(true);
    expect(rp.tabs[0].fileRevealRequest).toMatchObject({
      path: "src/app.ts",
      line: 42,
      endLine: 48,
      fromHistory: true,
      restoreScrollTop: 312,
    });
    expect(useApp.getState().workspace.rightPanelWidth).toBe(520);
    expect(getRestoredChatScroll(restoredTabId)).toEqual({
      scrollTop: 940,
      chatAnchor: { index: 118, offset: -37 },
      atBottom: false,
    });
    expect(mem.data.get(WORKSPACE_STATE_STORAGE_KEY)).toBeTruthy();
  });

  it("does not restore drafts that have expired past the 7-day TTL", async () => {
    const cwd = "/path/to/workspace";
    const expiredAt = Date.now() - DEFAULT_DRAFT_TTL_MS - 60_000;
    saveMainDraft(draftWelcomeKey(cwd), { draft: "stale draft" }, { now: expiredAt });

    useApp.getState().setWelcomeCwd(cwd);
    expect(useApp.getState().welcomeTab.draft).toBe("");
    expect(loadMainDraft(draftWelcomeKey(cwd))).toBeNull();
  });

  it("preserves Welcome drafts when sending or initializing existing sessions in the same cwd", () => {
    const cwd = "/path/to/workspace";
    saveMainDraft(draftWelcomeKey(cwd), { draft: "keep welcome draft" });
    useApp.setState((state) => ({
      welcomeTab: { ...state.welcomeTab, cwd, draft: "keep welcome draft" },
      tabs: {
        "existing-sess": {
          ...state.welcomeTab,
          id: "existing-sess",
          cwd,
          draft: "session draft",
          chat: createChatState({ cwd, sessionId: "sess-existing", harness: "claude" }),
        },
        "empty-new": {
          ...state.welcomeTab,
          id: "empty-new",
          cwd,
          draft: "",
          chat: createChatState({ cwd, harness: "claude" }),
        },
      },
    }));

    // Sending (clearing draft) in an existing session must NOT delete the Welcome draft.
    useApp.setState((state) => ({
      tabs: {
        ...state.tabs,
        "existing-sess": { ...state.tabs["existing-sess"], draft: "" },
      },
    }));
    expect(loadMainDraft(draftWelcomeKey(cwd))?.draft).toBe("keep welcome draft");

    // Empty new tab acquiring sessionId must NOT steal the Welcome draft.
    useApp.setState((state) => ({
      tabs: {
        ...state.tabs,
        "empty-new": {
          ...state.tabs["empty-new"],
          chat: { ...state.tabs["empty-new"].chat, sessionId: "sess-empty-acquired" },
        },
      },
    }));
    expect(loadMainDraft(draftWelcomeKey(cwd))?.draft).toBe("keep welcome draft");
    expect(loadMainDraft(draftSessionKey("claude", "sess-empty-acquired"))).toBeNull();
  });

  it("saves Welcome draft once folder is picked and preserves unsent + New Chat workspace across restart", async () => {
    const cwd = "/path/to/new-project";
    // Type draft before selecting a folder, then select folder.
    useApp.setState((state) => ({
      welcomeTab: { ...state.welcomeTab, cwd: "", draft: "pre-folder draft" },
    }));
    useApp.getState().setWelcomeCwd(cwd);
    flushAppPersistenceForTest();
    expect(loadMainDraft(draftWelcomeKey(cwd))?.draft).toBe("pre-folder draft");

    // Switch to an unsent + New Chat tab (no sessionId) and verify welcomeCwd is saved.
    useApp.setState((state) => ({
      tabs: {
        "unsent-new": {
          ...state.welcomeTab,
          id: "unsent-new",
          cwd,
          draft: "new chat draft",
          chat: createChatState({ cwd, harness: "claude" }),
        },
      },
      activeTabId: "unsent-new",
      welcomeTab: { ...state.welcomeTab, cwd: "", draft: "" },
    }));
    flushAppPersistenceForTest();
    expect(loadWorkspaceState().welcomeCwd).toBe(cwd);
    expect(loadMainDraft(draftWelcomeKey(cwd))?.draft).toBe("new chat draft");

    resetStoreState();
    await useApp.getState().boot();
    expect(useApp.getState().welcomeTab.cwd).toBe(cwd);
    expect(useApp.getState().welcomeTab.draft).toBe("new chat draft");
  });

  it("persists AI-generated commit drafts, restores review workbench tabs, and drops missing image attachments", async () => {
    const cwd = "/path/to/workspace";
    startCommitGeneration(
      {
        tabId: "tab-ai",
        cwd,
        repo: { relPath: ".", name: "workspace", absPath: cwd, branch: "main" },
        files: [
          {
            path: "src/index.ts",
            oldPath: null,
            status: "modified",
            hasStaged: false,
            hasUnstaged: true,
            additions: 2,
            deletions: 1,
          },
        ],
      },
      {
        fetchContext: async () => ({ recentCommits: [], conventions: [] }),
        fetchFileDiff: async () => ({
          repoRelPath: ".",
          filePath: "src/index.ts",
          workspaceRelPath: "src/index.ts",
          oldPath: null,
          status: "modified",
          staged: false,
          isBinary: false,
          isTruncated: false,
          additions: 2,
          deletions: 1,
          firstChangedLine: 1,
          rawSnippet: "",
          hunks: [],
        }),
        generate: async () => "feat: generated message",
        tabCwd: () => cwd,
        notify: () => {},
      },
    );
    await vi.runAllTimersAsync();
    flushPendingPersistence();
    expect(loadCommitDraft(cwd, ".")?.message).toBe("feat: generated message");

    // Reopening a session with saved missing disk image drops the image and dangling mention chip.
    const sessionId = "sess-missing-img";
    const summary = {
      id: sessionId,
      path: `${cwd}/.sessions/missing.jsonl`,
      cwd,
      projectName: "workspace",
      title: "Missing image",
      harness: "claude" as const,
      modifiedAtMs: Date.now(),
    };
    saveMainDraft(draftSessionKey("claude", sessionId), {
      draft: "See missing image",
      segments: [
        { type: "text", text: "See " },
        { type: "mention", attachmentId: "gone-img", label: "图片 1", path: `${cwd}/gone.png`, kind: "image" },
      ],
      attachments: [
        { id: "gone-img", kind: "image", index: 1, name: "gone.png", path: `${cwd}/gone.png`, mediaType: "image/png" },
      ],
    });
    mockBridge.listSessions.mockResolvedValue([summary]);
    mockBridge.loadSession.mockResolvedValue({ sessionId, cwd, messages: [] });
    mockBridge.readImageFile.mockRejectedValue(new Error("ENOENT"));

    // Also verify activeWorkbenchTabKey="review" reopens the Review tab and TASK_STORAGE Claude loads transcript.
    useApp.setState((state) => ({
      tabs: {
        "task-claude": {
          ...state.welcomeTab,
          id: "task-claude",
          cwd,
          harness: "claude",
          title: "Missing image",
          task: { paused: true, restored: true },
          chat: createChatState({ cwd, sessionId, harness: "claude" }),
        },
      },
      activeTabId: "task-claude",
      rightPanels: {
        "task-claude": {
          open: true,
          fullscreen: false,
          fullscreenMainActive: false,
          activeId: "rt-rev",
          tabs: [{ id: "rt-rev", kind: "review", title: "Git" }],
        },
      },
    }));
    flushAppPersistenceForTest();

    resetStoreState();
    useApp.setState((state) => ({
      tabs: {
        "task-claude": {
          ...state.welcomeTab,
          id: "task-claude",
          cwd,
          harness: "claude",
          title: "Missing image",
          task: { paused: true, restored: true },
          chat: createChatState({ cwd, sessionId, harness: "claude" }),
        },
      },
    }));
    await useApp.getState().boot();
    await vi.runAllTimersAsync();
    for (let i = 0; i < 6; i += 1) await Promise.resolve();

    expect(mockBridge.loadSession).toHaveBeenCalledWith(summary.path);
    const tab = useApp.getState().tabs["task-claude"];
    expect(tab.attachments).toEqual([]);
    expect(tab.segments.filter((s) => s.type === "mention")).toEqual([]);
    const rp = useApp.getState().rightPanels["task-claude"];
    expect(rp?.open).toBe(true);
    expect(rp?.tabs.some((t) => t.kind === "review")).toBe(true);
  });
});
