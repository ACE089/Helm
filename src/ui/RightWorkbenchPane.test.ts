import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RightWorkbenchTab, TabState } from "../app-store";

const mockGuard = {
  reachable: true,
  canLaunch: true,
  gateOpen: true,
  exitIp: null,
  country: null,
  region: null,
  city: null,
  timezone: null,
  leaseExpiresAt: null,
  lastCheckedAt: null,
  error: null,
};

let mockState: Record<string, unknown> = {};

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => [
      typeof initial === "function" ? (initial as () => unknown)() : initial,
      vi.fn(),
    ],
    useRef: (initial: unknown) => ({ current: initial }),
    useEffect: vi.fn(),
    useLayoutEffect: vi.fn(),
    useMemo: (factory: () => unknown) => factory(),
  };
});

vi.mock("./GuardPill", () => ({
  GuardPill: () => null,
  LeaseLine: () => null,
  useLeaseRemaining: () => null,
}));

vi.mock("./ReviewPane", () => ({
  ReviewPane: () => null,
}));

vi.mock("./SideChatPane", () => ({
  SideChatView: () => null,
}));

vi.mock("./SubagentsPane", () => ({
  SubagentsPane: () => null,
}));

vi.mock("./SwarmPanel", () => ({
  SwarmPanel: () => null,
}));

vi.mock("./BackgroundTasksPane", () => ({
  BackgroundTasksPane: () => null,
}));

vi.mock("./FilesPane", () => ({
  FilesPane: () => null,
}));

vi.mock("./TerminalPane", () => ({
  default: () => null,
}));

const mockOpenFileInWorkbench = vi.fn();

vi.mock("../app-store", () => {
  const useApp = Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) => selector(mockState),
    {
      getState: () => ({
        toggleRightPanel: vi.fn(),
        openRightLauncher: vi.fn(),
        chooseLauncherEntry: vi.fn(),
        openFileInWorkbench: mockOpenFileInWorkbench,
        selectRightTab: vi.fn(),
        closeRightTab: vi.fn(),
        setRightPanelFullscreen: vi.fn(),
        toggleRightPanelFullscreen: vi.fn(),
        selectFullscreenMain: vi.fn(),
        selectSubagentInWorkbench: vi.fn(),
        setRightPanelWidth: vi.fn(),
        moveRightTab: vi.fn(),
      }),
    },
  );
  return { MAIN_CHAT_TAB: "main-chat", useApp };
});

import { Activity } from "react";
import { BackgroundTasksPane } from "./BackgroundTasksPane";
import { FilesPane } from "./FilesPane";
import { ReviewPane } from "./ReviewPane";
import {
  getWorkbenchQuickMenuEntries,
  parseLauncherFileQuery,
  RightWorkbenchPane,
  shouldIncludeHiddenFiles,
} from "./RightWorkbenchPane";
import { SideChatView } from "./SideChatPane";
import { SubagentsPane } from "./SubagentsPane";
import { SwarmPanel } from "./SwarmPanel";
import { TabStrip } from "./TabStrip";

function makeTab(id: string, harness: TabState["harness"] = "claude", cwd = "/path/to/workspace"): TabState {
  return {
    id,
    harness,
    cwd,
    title: "Session",
    chat: {
      harness,
      cwd,
      status: "idle",
      items: [],
      pending: [],
      subagents: {},
      shellTasks: [],
      finishedShellTasks: [],
      sessionId: `session-${id}`,
    },
  } as unknown as TabState;
}

function collectElements(node: ReactNode, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  out.push(node);
  const children = (node.props as { children?: ReactNode }).children;
  if (children !== undefined) collectElements(children, out);
  return out;
}

function renderWorkbenchTree(
  tab: TabState,
  opts: {
    tabs: RightWorkbenchTab[];
    activeId: string;
    fullscreen?: boolean;
    fullscreenMainActive?: boolean;
    mainChatSlot?: ReactNode;
    mainTabIndex?: number;
  },
): ReactElement[] {
  mockState = {
    settings: { shortcuts: {} },
    guard: mockGuard,
    guardEnabled: false,
    rightPanels: {
      [tab.id]: {
        open: true,
        fullscreen: Boolean(opts.fullscreen),
        fullscreenMainActive: Boolean(opts.fullscreenMainActive),
        mainTabIndex: opts.mainTabIndex,
        activeId: opts.activeId,
        tabs: opts.tabs,
      },
    },
    sideChats: { [tab.id]: { open: true, fullscreen: false, activeId: "", threads: [] } },
    workspace: { rightPanelWidth: 460, sessionAliases: {} },
  };
  const tree = RightWorkbenchPane({
    tab,
    fullscreen: opts.fullscreen,
    mainChatSlot: opts.mainChatSlot,
  });
  return collectElements(tree);
}

function findActivities(elements: ReactElement[]) {
  return elements.filter((el) => el.type === Activity).map((el) => {
    const props = el.props as { mode?: string; children: ReactElement };
    return {
      key: el.key,
      mode: props.mode,
      child: props.children,
    };
  });
}

describe("RightWorkbenchPane Activity preservation", () => {
  beforeEach(() => {
    mockState = {};
    mockOpenFileInWorkbench.mockReset();
  });

  it("pins the fullscreen main chat ahead of the workbench tabs despite a previous main chat position", () => {
    const elements = renderWorkbenchTree(makeTab("main-1"), {
      tabs: [
        { id: "rev-1", kind: "review", title: "Git" },
        { id: "files-1", kind: "files", title: "查看文件" },
      ],
      activeId: "rev-1",
      fullscreen: true,
      mainTabIndex: 2,
    });
    const strip = elements.find((el) => el.type === TabStrip);
    expect(strip?.props).toMatchObject({
      tabs: [{ id: "main-chat" }, { id: "rev-1" }, { id: "files-1" }],
      pinFirstTab: true,
    });
  });

  it("keeps ReviewPane mounted inside Activity when switching to fullscreen main chat and back", () => {
    const tab = makeTab("main-1");
    const reviewTab: RightWorkbenchTab = { id: "rev-1", kind: "review", title: "Git" };
    const slot = createElement("div", { "data-testid": "main-chat-slot" });

    const reviewVisible = renderWorkbenchTree(tab, {
      tabs: [reviewTab],
      activeId: reviewTab.id,
      fullscreen: true,
      fullscreenMainActive: false,
      mainChatSlot: slot,
    });
    const visibleActivities = findActivities(reviewVisible);
    expect(visibleActivities).toHaveLength(1);
    expect(visibleActivities[0].key).toBe("main-1:rev-1");
    expect(visibleActivities[0].mode).toBe("visible");
    expect(visibleActivities[0].child.type).toBe(ReviewPane);
    expect(reviewVisible.some((el) => el === slot)).toBe(false);

    const mainVisible = renderWorkbenchTree(tab, {
      tabs: [reviewTab],
      activeId: reviewTab.id,
      fullscreen: true,
      fullscreenMainActive: true,
      mainChatSlot: slot,
    });
    const hiddenActivities = findActivities(mainVisible);
    expect(hiddenActivities).toHaveLength(1);
    expect(hiddenActivities[0].key).toBe("main-1:rev-1");
    expect(hiddenActivities[0].mode).toBe("hidden");
    expect(hiddenActivities[0].child.type).toBe(ReviewPane);
    expect(mainVisible.some((el) => el === slot)).toBe(true);

    const backToReview = renderWorkbenchTree(tab, {
      tabs: [reviewTab],
      activeId: reviewTab.id,
      fullscreen: true,
      fullscreenMainActive: false,
      mainChatSlot: slot,
    });
    const restoredActivities = findActivities(backToReview);
    expect(restoredActivities).toHaveLength(1);
    expect(restoredActivities[0].key).toBe("main-1:rev-1");
    expect(restoredActivities[0].mode).toBe("visible");
    expect(restoredActivities[0].child.type).toBe(ReviewPane);
  });

  it("keeps review, side_chat, subagents, and tasks mounted with their own props and hides inactive ones", () => {
    const tab = makeTab("main-2", "claude");
    const tabs: RightWorkbenchTab[] = [
      { id: "rev-1", kind: "review", title: "Git" },
      { id: "rt-t1", kind: "side_chat", title: "侧边聊天 1", threadId: "t1" },
      { id: "rt-t2", kind: "side_chat", title: "侧边聊天 2", threadId: "t2" },
      { id: "sub-1", kind: "subagents", title: "子智能体", subagentId: "agent-a" },
      { id: "task-1", kind: "tasks", title: "后台任务", shellTask: { id: "sh-9", threadId: "t1" } },
      { id: "files-1", kind: "files", title: "查看文件" },
      { id: "term-1", kind: "terminal", title: "终端" },
      { id: "launch-1", kind: "launcher", title: "新建标签" },
    ];

    const elements = renderWorkbenchTree(tab, {
      tabs,
      activeId: "rev-1",
      fullscreen: false,
    });

    const activities = findActivities(elements);
    expect(activities.map((a) => ({ key: a.key, mode: a.mode, type: a.child.type }))).toEqual([
      { key: "main-2:rev-1", mode: "visible", type: ReviewPane },
      { key: "main-2:rt-t1", mode: "hidden", type: SideChatView },
      { key: "main-2:rt-t2", mode: "hidden", type: SideChatView },
      { key: "main-2:sub-1", mode: "hidden", type: SubagentsPane },
      { key: "main-2:task-1", mode: "hidden", type: BackgroundTasksPane },
    ]);

    expect((activities[1].child.props as { threadId?: string }).threadId).toBe("t1");
    expect((activities[2].child.props as { threadId?: string }).threadId).toBe("t2");
    expect((activities[3].child.props as { selectedSubagentId?: string | null }).selectedSubagentId).toBe("agent-a");
    expect((activities[4].child.props as { taskId?: string; threadId?: string }).taskId).toBe("sh-9");
    expect((activities[4].child.props as { taskId?: string; threadId?: string }).threadId).toBe("t1");

    const filesPane = elements.find((el) => el.type === FilesPane);
    expect(filesPane).toBeDefined();
    expect((filesPane!.props as { active: boolean; workbenchTabId: string }).active).toBe(false);
    expect((filesPane!.props as { workbenchTabId: string }).workbenchTabId).toBe("files-1");

    const filesWrapper = elements.find(
      (el) => el.type === "div" && el.key === "main-2:files-1",
    );
    expect(filesWrapper).toBeDefined();
    expect((filesWrapper!.props as { hidden?: boolean }).hidden).toBe(true);
  });

  it("wraps SwarmPanel in Activity for antigravity subagents tabs", () => {
    const tab = makeTab("main-agy", "antigravity");
    const subTab: RightWorkbenchTab = { id: "sub-agy", kind: "subagents", title: "子智能体", subagentId: "worker-1" };

    const elements = renderWorkbenchTree(tab, {
      tabs: [subTab],
      activeId: subTab.id,
      fullscreen: true,
    });
    const activities = findActivities(elements);
    expect(activities).toHaveLength(1);
    expect(activities[0].key).toBe("main-agy:sub-agy");
    expect(activities[0].mode).toBe("visible");
    expect(activities[0].child.type).toBe(SwarmPanel);
    expect((activities[0].child.props as { selectedSubagentId?: string | null }).selectedSubagentId).toBe("worker-1");
  });

  it("scopes Activity and FilesPane keys by main tab id to prevent cross-session leakage", () => {
    const tabA = makeTab("session-a", "claude", "/path/to/repo-a");
    const tabB = makeTab("session-b", "claude", "/path/to/repo-b");
    const sharedTabs: RightWorkbenchTab[] = [
      { id: "rev-same", kind: "review", title: "Git" },
      { id: "files-same", kind: "files", title: "查看文件" },
    ];

    const elementsA = renderWorkbenchTree(tabA, { tabs: sharedTabs, activeId: "rev-same" });
    const elementsB = renderWorkbenchTree(tabB, { tabs: sharedTabs, activeId: "rev-same" });

    expect(findActivities(elementsA)[0].key).toBe("session-a:rev-same");
    expect(findActivities(elementsB)[0].key).toBe("session-b:rev-same");
    expect(elementsA.some((el) => el.type === "div" && el.key === "session-a:files-same")).toBe(true);
    expect(elementsB.some((el) => el.type === "div" && el.key === "session-b:files-same")).toBe(true);
  });

  it("unmounts closed tabs and preserves empty-tabs SideChatView fallback", () => {
    const tab = makeTab("main-close");
    const reviewTab: RightWorkbenchTab = { id: "rev-1", kind: "review", title: "Git" };
    const sideTab: RightWorkbenchTab = { id: "rt-1", kind: "side_chat", title: "侧边聊天", threadId: "t1" };

    const withBoth = renderWorkbenchTree(tab, { tabs: [reviewTab, sideTab], activeId: "rt-1" });
    expect(findActivities(withBoth).map((a) => a.key)).toEqual(["main-close:rev-1", "main-close:rt-1"]);

    const afterClose = renderWorkbenchTree(tab, { tabs: [sideTab], activeId: "rt-1" });
    expect(findActivities(afterClose).map((a) => a.key)).toEqual(["main-close:rt-1"]);

    const empty = renderWorkbenchTree(tab, { tabs: [], activeId: "" });
    expect(findActivities(empty)).toHaveLength(0);
    const fallback = empty.find((el) => el.type === SideChatView);
    expect(fallback).toBeDefined();
    expect((fallback!.props as { threadId?: string }).threadId).toBeUndefined();
  });

  it("does not hide active tab when fullscreenMainActive is true without mainChatSlot", () => {
    const tab = makeTab("main-no-slot");
    const reviewTab: RightWorkbenchTab = { id: "rev-1", kind: "review", title: "Git" };

    const elements = renderWorkbenchTree(tab, {
      tabs: [reviewTab],
      activeId: reviewTab.id,
      fullscreen: true,
      fullscreenMainActive: true,
    });
    const activities = findActivities(elements);
    expect(activities).toHaveLength(1);
    expect(activities[0].mode).toBe("visible");
  });

  it("orders quick add menu entries and respects harness capabilities", () => {
    expect(
      getWorkbenchQuickMenuEntries({ allowSideChat: true, allowSubagents: true }).map((entry) => entry.kind),
    ).toEqual(["side_chat", "terminal", "review", "files", "subagents"]);

    expect(
      getWorkbenchQuickMenuEntries({ allowSideChat: false, allowSubagents: false }).map((entry) => entry.kind),
    ).toEqual(["terminal", "review", "files"]);
  });

  it("parses launcher file queries with optional line ranges and normalizes slashes", () => {
    expect(parseLauncherFileQuery("   ")).toEqual({ query: "" });
    expect(parseLauncherFileQuery("src\\ui\\App.tsx")).toEqual({ query: "src/ui/App.tsx" });
    expect(parseLauncherFileQuery("src/App.tsx:42")).toEqual({ query: "src/App.tsx", line: 42 });
    expect(parseLauncherFileQuery("src/App.tsx:42:8")).toEqual({ query: "src/App.tsx", line: 42 });
    expect(parseLauncherFileQuery("src/App.tsx:10-20")).toEqual({
      query: "src/App.tsx",
      line: 10,
      endLine: 20,
    });
    expect(parseLauncherFileQuery("src/App.tsx#L12-L18")).toEqual({
      query: "src/App.tsx",
      line: 12,
      endLine: 18,
    });
    expect(parseLauncherFileQuery("src/App.tsx#l9")).toEqual({ query: "src/App.tsx", line: 9 });
    expect(parseLauncherFileQuery(":42")).toEqual({ query: ":42" });
    expect(parseLauncherFileQuery("src/App.tsx:0")).toEqual({ query: "src/App.tsx:0" });
    expect(parseLauncherFileQuery("src/App.tsx:20-10")).toEqual({ query: "src/App.tsx", line: 20 });
  });

  it("enables hidden file matching only when the query targets a dot-prefixed segment", () => {
    expect(shouldIncludeHiddenFiles("App.tsx")).toBe(false);
    expect(shouldIncludeHiddenFiles("src/ui/App.tsx")).toBe(false);
    expect(shouldIncludeHiddenFiles(".gitignore")).toBe(true);
    expect(shouldIncludeHiddenFiles(".github/workflows")).toBe(true);
    expect(shouldIncludeHiddenFiles("packages/.env")).toBe(true);
  });

  it("wires launcher file selection to openFileInWorkbench with launcherTabId and line targets", () => {
    const tab = makeTab("main-launcher", "claude", "/path/to/workspace");
    const launcherTab: RightWorkbenchTab = { id: "launch-9", kind: "launcher", title: "新建标签" };
    const elements = renderWorkbenchTree(tab, {
      tabs: [launcherTab],
      activeId: launcherTab.id,
    });
    const launcher = elements.find(
      (el) => (el.props as { launcherTabId?: string }).launcherTabId === launcherTab.id,
    );
    expect(launcher).toBeDefined();
    const props = launcher!.props as {
      cwd: string;
      onOpenFile: (path: string, line?: number, endLine?: number) => void;
    };
    expect(props.cwd).toBe("/path/to/workspace");
    props.onOpenFile("repo-a/src/App.tsx", 12, 18);
    expect(mockOpenFileInWorkbench).toHaveBeenCalledWith("repo-a/src/App.tsx", {
      tabId: "main-launcher",
      knownRelative: true,
      launcherTabId: "launch-9",
      line: 12,
      endLine: 18,
    });
  });
});
