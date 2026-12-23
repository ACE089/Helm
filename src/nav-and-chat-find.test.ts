import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "./bridge/mock";
import type { Bridge } from "./bridge/types";
import {
  MAX_FILE_NAV_HISTORY,
  pushFileNavLocation,
  registerFileViewerSnapshot,
  sameFileNavLocation,
  stepFileNavHistory,
  updateCurrentFileNavLocation,
  useApp,
  type FileNavHistory,
} from "./app-store";
import {
  ChatFindBar,
  clearOwnedFindHighlights,
  findTextMatchOffsets,
  paintOwnedFindHighlights,
  resolveFindTarget,
  stepFindIndex,
} from "./ui/MessageList";

const mock = createMockBridge("claude");
vi.mock("./bridge", () => ({
  bridge: new Proxy({} as Bridge, { get: (_, key) => mock[key as keyof Bridge] }),
}));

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

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.restoreAllMocks();
});

let tabSeq = 0;
function makeWorkspaceTab(cwd = `/path/to/workspace-nav-${++tabSeq}`): string {
  useApp.setState({ activeTabId: null });
  useApp.getState().setHarness("claude");
  useApp.getState().newChat(cwd);
  return useApp.getState().activeTabId!;
}

describe("File navigation history pure helpers", () => {
  it("deduplicates identical consecutive entries, updates metadata, truncates forward stack, and caps length", () => {
    expect(
      sameFileNavLocation({ path: "a.ts", line: 10 }, { path: "a.ts", line: 10 }),
    ).toBe(true);
    expect(
      sameFileNavLocation({ path: "a.ts", line: 10 }, { path: "a.ts", line: 20 }),
    ).toBe(false);

    let history: FileNavHistory = { entries: [], index: -1 };
    history = pushFileNavLocation(history, { path: "A.java", line: 128 });
    history = pushFileNavLocation(history, { path: "A.java", line: 128, scrollTop: 420 });
    expect(history.entries).toHaveLength(1);
    expect(history.entries[0].scrollTop).toBe(420);

    history = pushFileNavLocation(history, { path: "B.java", line: 56 });
    history = pushFileNavLocation(history, { path: "C.java", line: 92 });
    const back = stepFileNavHistory(history, -1)!;
    expect(back.target).toMatchObject({ path: "B.java", line: 56 });
    history = updateCurrentFileNavLocation(back.history, { scrollTop: 180, selectionText: "saveUser" });

    // Pushing a new location truncates forward entry C.java:92
    history = pushFileNavLocation(history, { path: "D.java", line: 37 });
    expect(history.entries.map((e) => `${e.path}:${e.line}`)).toEqual([
      "A.java:128",
      "B.java:56",
      "D.java:37",
    ]);
    expect(stepFileNavHistory(history, 1)).toBeNull();

    // Bounded to MAX_FILE_NAV_HISTORY
    for (let i = 0; i < MAX_FILE_NAV_HISTORY + 10; i += 1) {
      history = pushFileNavLocation(history, { path: `f${i}.ts`, line: i });
    }
    expect(history.entries).toHaveLength(MAX_FILE_NAV_HISTORY);
    expect(history.index).toBe(MAX_FILE_NAV_HISTORY - 1);
  });
});

describe("File navigation history store integration (⌘[ / ⌘])", () => {
  it("tracks multi-file chain, live scrollTop/selection capture, back x3, forward x2, and closed-tab reopen", async () => {
    const tabId = makeWorkspaceTab();
    const state = useApp.getState;

    await state().openFileInWorkbench("src/UserController.java", { tabId, line: 128, knownRelative: true });
    const firstRightTabId = state().rightPanels[tabId].activeId;

    // Register live snapshot for the first viewer (simulating scrolled position + selected symbol)
    let liveState = {
      path: "src/UserController.java",
      line: 128,
      scrollTop: 940,
      selectionStartLine: 128,
      selectionEndLine: 128,
      selectionText: "userService.findById",
    };
    const unregister = registerFileViewerSnapshot(firstRightTabId, () => liveState);

    // Navigate B -> C -> D (all live as secondary file tabs inside the singleton files tab)
    await state().openFileInWorkbench("services/app/UserService.java", { tabId, line: 56, knownRelative: true, newTab: true });
    const filesTabId = state().rightPanels[tabId].activeId;
    expect(filesTabId).toBe(firstRightTabId);
    expect(state().rightPanels[tabId].tabs.filter((t) => t.kind === "files")).toHaveLength(1);
    expect(
      state().rightPanels[tabId].tabs.find((t) => t.id === filesTabId)?.fileTabs?.map((f) => f.path),
    ).toEqual(["src/UserController.java", "services/app/UserService.java"]);

    liveState = {
      path: "services/app/UserService.java",
      line: 56,
      scrollTop: 310,
      selectionStartLine: 56,
      selectionEndLine: 56,
      selectionText: "findById",
    };

    await state().openFileInWorkbench("services/app/UserRepository.java", { tabId, line: 92, knownRelative: true });
    await state().openFileInWorkbench("services/app/UserMapper.xml", { tabId, line: 37, knownRelative: true });

    expect(state().fileNavHistories[tabId].entries.map((e) => `${e.path}:${e.line}`)).toEqual([
      "src/UserController.java:128",
      "services/app/UserService.java:56",
      "services/app/UserRepository.java:92",
      "services/app/UserMapper.xml:37",
    ]);

    // Back x2 within the singleton files tab
    expect(state().navigateFileHistory(-1, tabId)).toBe(true);
    expect(state().rightPanels[tabId].tabs.find((t) => t.id === filesTabId)?.fileRevealRequest).toMatchObject({
      path: "services/app/UserRepository.java",
      line: 92,
      fromHistory: true,
    });

    expect(state().navigateFileHistory(-1, tabId)).toBe(true);
    expect(state().rightPanels[tabId].tabs.find((t) => t.id === filesTabId)?.fileRevealRequest).toMatchObject({
      path: "services/app/UserService.java",
      line: 56,
      fromHistory: true,
      restoreScrollTop: 310,
    });

    // Close the files tab before stepping back -> should reopen automatically with restored snapshot!
    state().closeRightTab(filesTabId, tabId);
    expect(state().rightPanels[tabId].tabs.some((t) => t.id === filesTabId)).toBe(false);

    expect(state().navigateFileHistory(-1, tabId)).toBe(true);
    const reopenedId = state().rightPanels[tabId].activeId;
    expect(reopenedId).not.toBe(firstRightTabId);
    expect(state().rightPanels[tabId].tabs.find((t) => t.id === reopenedId)?.fileRevealRequest).toMatchObject({
      path: "src/UserController.java",
      line: 128,
      fromHistory: true,
      restoreScrollTop: 940,
      restoreSelectionStartLine: 128,
      restoreSelectionEndLine: 128,
      restoreSelectionText: "userService.findById",
    });
    expect(state().fileNavHistories[tabId].entries[0].rightTabId).toBe(reopenedId);

    // Forward x2
    expect(state().navigateFileHistory(1, tabId)).toBe(true);
    expect(state().fileNavHistories[tabId].index).toBe(1);
    expect(state().navigateFileHistory(1, tabId)).toBe(true);
    expect(state().fileNavHistories[tabId].index).toBe(2);

    // Same-file jump recording (e.g. go-to-definition inside the same file)
    state().recordFileNavJump(
      tabId,
      { rightTabId: reopenedId, path: "services/app/UserRepository.java", line: 92 },
      { rightTabId: reopenedId, path: "services/app/UserRepository.java", line: 210 },
    );
    expect(state().fileNavHistories[tabId].entries.map((e) => `${e.path}:${e.line}`)).toEqual([
      "src/UserController.java:128",
      "services/app/UserService.java:56",
      "services/app/UserRepository.java:92",
      "services/app/UserRepository.java:210",
    ]);
    expect(state().navigateFileHistory(-1, tabId)).toBe(true);
    expect(state().fileNavHistories[tabId].index).toBe(2);

    unregister();
  });

  it("keeps a single top-level files tab and tracks multiple open files as secondary fileTabs", async () => {
    const tabId = makeWorkspaceTab();
    const state = useApp.getState;

    await state().openFileInWorkbench("src/a.ts", { tabId, knownRelative: true });
    const firstId = state().rightPanels[tabId].activeId;
    await state().openFileInWorkbench("src/b.ts", { tabId, knownRelative: true });
    await state().openFileInWorkbench("src/c.ts", { tabId, knownRelative: true, newTab: true });

    const filesTabs = state().rightPanels[tabId].tabs.filter((t) => t.kind === "files");
    expect(filesTabs).toHaveLength(1);
    expect(state().rightPanels[tabId].activeId).toBe(firstId);
    expect(filesTabs[0].fileTabs?.map((f) => f.path)).toEqual([
      "src/a.ts",
      "src/b.ts",
      "src/c.ts",
    ]);
  });
});

describe("Session result handoff", () => {
  it("targets the requested tab and drops a pending reveal when the user switches away", async () => {
    const id = makeWorkspaceTab();
    const other = makeWorkspaceTab();
    const { cwd, harness } = useApp.getState().tabs[id];
    const entry = { tabId: id, sessionId: null, summary: null, key: id, harness, cwd, title: "example",
      projectName: "example", time: 1, live: false, pinned: false, archived: false, status: "idle" as const };
    const hit = { entry, query: "word", role: "assistant" as const, snippet: "some word", itemId: "a1" };
    await useApp.getState().openSessionSearchResult(hit);
    expect(useApp.getState().activeTabId).toBe(id);
    expect(useApp.getState().chatScrollRequest).toMatchObject({ tabId: id, search: { query: "word", itemId: "a1" } });
    useApp.getState().selectTab(other);
    expect(useApp.getState().chatScrollRequest).toBeNull();
  });
});

describe("Context-aware chat find helpers & ChatFindBar", () => {
  it("routes ⌘F based on active focus scope, fullscreen pane, and modal state", () => {
    const makeEl = (scope: string | null) =>
      ({
        closest: (selector: string) =>
          scope && selector === "[data-find-scope]"
            ? { getAttribute: () => scope }
            : null,
      }) as unknown as Element;

    expect(
      resolveFindTarget({
        activeElement: makeEl("files"),
        settingsOpen: false,
        tasksOpen: false,
        hasModal: false,
        hasActiveTab: true,
      }),
    ).toBe("files");
    expect(
      resolveFindTarget({
        activeElement: makeEl("side_chat"),
        settingsOpen: false,
        tasksOpen: false,
        hasModal: false,
        hasActiveTab: true,
      }),
    ).toBe("side_chat");
    expect(
      resolveFindTarget({
        activeElement: makeEl(null),
        settingsOpen: false,
        tasksOpen: false,
        hasModal: false,
        hasActiveTab: true,
      }),
    ).toBe("main_chat");
    expect(
      resolveFindTarget({
        activeElement: makeEl(null),
        settingsOpen: false,
        tasksOpen: false,
        hasModal: false,
        hasActiveTab: true,
        filesFullscreen: true,
      }),
    ).toBe("files");
    expect(
      resolveFindTarget({
        activeElement: makeEl(null),
        settingsOpen: false,
        tasksOpen: false,
        hasModal: false,
        hasActiveTab: true,
        sideChatFullscreen: true,
      }),
    ).toBe("side_chat");
    expect(
      resolveFindTarget({
        activeElement: makeEl("main_chat"),
        settingsOpen: true,
        tasksOpen: false,
        hasModal: false,
        hasActiveTab: true,
      }),
    ).toBe("none");
    expect(
      resolveFindTarget({
        activeElement: makeEl("side_chat"),
        settingsOpen: false,
        tasksOpen: false,
        hasModal: true,
        hasActiveTab: true,
      }),
    ).toBe("none");
    expect(
      resolveFindTarget({
        activeElement: makeEl("main_chat"),
        settingsOpen: false,
        tasksOpen: true,
        hasModal: false,
        hasActiveTab: true,
      }),
    ).toBe("none");

    // macOS WKWebView: activeElement stays body/composer, lastPointerScope & selectionNode route accurately
    expect(
      resolveFindTarget({
        activeElement: makeEl(null),
        lastPointerScope: "files",
        filesVisible: true,
        settingsOpen: false,
        tasksOpen: false,
        hasModal: false,
        hasActiveTab: true,
      }),
    ).toBe("files");
    expect(
      resolveFindTarget({
        activeElement: makeEl(null),
        lastPointerScope: "side_chat",
        sideChatVisible: true,
        settingsOpen: false,
        tasksOpen: false,
        hasModal: false,
        hasActiveTab: true,
      }),
    ).toBe("side_chat");
    expect(
      resolveFindTarget({
        activeElement: makeEl(null),
        lastPointerScope: "files",
        filesVisible: false,
        sideChatVisible: false,
        settingsOpen: false,
        tasksOpen: false,
        hasModal: false,
        hasActiveTab: true,
      }),
    ).toBe("main_chat");
    expect(
      resolveFindTarget({
        activeElement: makeEl(null),
        selectionNode: makeEl("files") as unknown as Node,
        filesVisible: true,
        settingsOpen: false,
        tasksOpen: false,
        hasModal: false,
        hasActiveTab: true,
      }),
    ).toBe("files");
    expect(
      resolveFindTarget({
        activeElement: makeEl(null),
        selectionNode: makeEl("side_chat") as unknown as Node,
        sideChatVisible: true,
        settingsOpen: false,
        tasksOpen: false,
        hasModal: false,
        hasActiveTab: true,
      }),
    ).toBe("side_chat");
  });

  it("protects active find highlights with an owner token so inactive panes never clear them", () => {
    const store = new Map<string, unknown>();
    const prevCss = (globalThis as { CSS?: unknown }).CSS;
    const prevHighlight = (globalThis as { Highlight?: unknown }).Highlight;
    Object.defineProperty(globalThis, "CSS", {
      configurable: true,
      writable: true,
      value: {
        highlights: {
          set: (name: string, value: unknown) => store.set(name, value),
          delete: (name: string) => store.delete(name),
        },
      },
    });
    Object.defineProperty(globalThis, "Highlight", {
      configurable: true,
      writable: true,
      value: class {
        ranges: unknown[];
        constructor(...ranges: unknown[]) {
          this.ranges = ranges;
        }
      },
    });

    try {
      const filesOwner = Symbol("files");
      const chatOwner = Symbol("chat");
      const fakeRange = {} as Range;

      paintOwnedFindHighlights(chatOwner, [fakeRange], [fakeRange]);
      expect(store.has("helm-find")).toBe(true);
      expect(store.has("helm-find-active")).toBe(true);

      // FilesPane cleaning up while chat owns highlights must NOT wipe them
      clearOwnedFindHighlights(filesOwner);
      expect(store.has("helm-find")).toBe(true);
      expect(store.has("helm-find-active")).toBe(true);

      // Chat owner cleaning up DOES clear them
      clearOwnedFindHighlights(chatOwner);
      expect(store.has("helm-find")).toBe(false);
      expect(store.has("helm-find-active")).toBe(false);
    } finally {
      Object.defineProperty(globalThis, "CSS", { configurable: true, writable: true, value: prevCss });
      Object.defineProperty(globalThis, "Highlight", { configurable: true, writable: true, value: prevHighlight });
    }
  });

  it("matches case-insensitively and case-sensitively with wrap-around stepping", () => {
    expect(findTextMatchOffsets("Hello world hello HELLO", "hello", false)).toEqual([
      { start: 0, end: 5 },
      { start: 12, end: 17 },
      { start: 18, end: 23 },
    ]);
    expect(findTextMatchOffsets("Hello world hello HELLO", "hello", true)).toEqual([
      { start: 12, end: 17 },
    ]);
    expect(findTextMatchOffsets("abc", "", false)).toEqual([]);
    expect(findTextMatchOffsets("İx😀[a].", "[A].")).toEqual([{ start: 4, end: 8 }]);

    expect(stepFindIndex(0, 0, 1)).toBe(0);
    expect(stepFindIndex(0, 3, -1)).toBe(2);
    expect(stepFindIndex(2, 3, 1)).toBe(0);
    expect(stepFindIndex(1, 3, 1)).toBe(2);
  });

  it("renders ChatFindBar counts and borderless icon-only controls cleanly", () => {
    const ref = React.createRef<HTMLInputElement>();
    const activeHtml = renderToStaticMarkup(
      React.createElement(ChatFindBar, {
        query: "hello",
        caseSensitive: true,
        activeIndex: 2,
        matchCount: 12,
        inputRef: ref,
        onQueryChange: () => {},
        onToggleCaseSensitive: () => {},
        onStep: () => {},
        onClose: () => {},
      }),
    );
    expect(activeHtml).toContain("3 / 12");
    expect(activeHtml).toContain('aria-pressed="true"');
    expect(activeHtml).toContain('data-chat-find-bar="true"');
    expect(activeHtml).not.toContain("border border-line bg-surface-2");

    const emptyHtml = renderToStaticMarkup(
      React.createElement(ChatFindBar, {
        query: "missing",
        caseSensitive: false,
        activeIndex: 0,
        matchCount: 0,
        inputRef: ref,
        onQueryChange: () => {},
        onToggleCaseSensitive: () => {},
        onStep: () => {},
        onClose: () => {},
      }),
    );
    expect(emptyHtml).toContain("0 / 0");
    expect(emptyHtml).toContain('aria-pressed="false"');
  });
});
