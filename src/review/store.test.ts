import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "../bridge/mock";
import type { Bridge, GitDiffHunk, SessionEventPayload, WorkspaceTreeCapture } from "../bridge/types";

const mockBridge = createMockBridge("default");
const listeners = new Set<(payload: SessionEventPayload) => void>();
const origOnSessionEvent = mockBridge.onSessionEvent.bind(mockBridge);

vi.mock("../bridge", () => ({
  bridge: new Proxy({} as Bridge, {
    get(_target, property) {
      if (property === "onSessionEvent") {
        return async (handler: (payload: SessionEventPayload) => void) => {
          listeners.add(handler);
          const off = await origOnSessionEvent(handler);
          return () => {
            listeners.delete(handler);
            off();
          };
        };
      }
      return mockBridge[property as keyof Bridge];
    },
  }),
}));

import { useApp } from "../app-store";
import { hunkFingerprint, useReviewStore } from "./store";

const storage = new Map<string, string>();

beforeAll(async () => {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("window", { location: { search: "" }, matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("document", { visibilityState: "hidden", documentElement: { dataset: {} } });
  // The side-chat tests stub startup, so there is no real turn to interrupt.
  vi.spyOn(mockBridge, "interrupt").mockResolvedValue("mock-interrupt");
  vi.spyOn(mockBridge, "harnessStatus").mockResolvedValue({
    id: "antigravity",
    label: "Antigravity",
    installed: false,
    binPath: null,
    version: null,
  });
  await useApp.getState().boot();
});

beforeEach(() => {
  storage.clear();
  useReviewStore.getState().resetForTest();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe("useReviewStore end-to-end", () => {
  it("persists repository order separately for each workspace", () => {
    const { setRepoOrder } = useReviewStore.getState();
    setRepoOrder("/path/to/first", ["api", "ui"]);
    setRepoOrder("/path/to/second", ["ui", "api"]);
    const expected = {
      "/path/to/first": ["api", "ui"],
      "/path/to/second": ["ui", "api"],
    };
    expect(useReviewStore.getState().repoOrderByCwd).toEqual(expected);
    expect(JSON.parse(storage.get("claude-helm.review.repo-order")!)).toEqual(expected);
  });

  it("captures turn start/end, migrates temp tabId -> sessionId mid-flight, and persists real diffs", async () => {
    let releaseCapture!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseCapture = resolve;
    });
    const origCapture = mockBridge.reviewCaptureTrees.bind(mockBridge);
    const captureSpy = vi.spyOn(mockBridge, "reviewCaptureTrees").mockImplementationOnce(async (cwd) => {
      await gate;
      return origCapture(cwd);
    });

    const startPromise = useReviewStore.getState().beginTurnCapture({
      sessionKey: "tab-temp-1",
      cwd: "/Users/demo/workspace",
      turnIndex: 0,
      userItemId: "u1",
      promptText: "Update header layout",
      now: 1000,
    });

    // Real sessionId arrives while beginTurnCapture is still awaiting reviewCaptureTrees
    useReviewStore.getState().migrateSessionKey("tab-temp-1", "real-sess-1");
    releaseCapture();
    const started = await startPromise;
    captureSpy.mockRestore();

    expect(started?.sessionKey).toBe("real-sess-1");
    expect(started?.key).toBe("real-sess-1#0");
    // Automatic session_start checkpoint recorded under migrated key
    expect(useReviewStore.getState().checkpointsBySession["real-sess-1"]?.[0]?.kind).toBe("session_start");

    // Simulate an edit on the first captured repo
    const firstRepo = started!.start[0].relPath;
    const expectedWsPath = `${firstRepo}/src/App.tsx`;
    const diffSpy = vi.spyOn(mockBridge, "reviewTreeDiffFiles").mockResolvedValueOnce({
      repoRelPath: firstRepo,
      baseTree: started!.start[0].tree!,
      targetTree: "tree-after-turn-0",
      truncated: false,
      files: [{ path: "src/App.tsx", oldPath: null, status: "modified", additions: 2, deletions: 1, isBinary: false }],
    });
    const fileDiffSpy = vi.spyOn(mockBridge, "reviewTreeFileDiff").mockResolvedValueOnce({
      repoRelPath: firstRepo,
      filePath: "src/App.tsx",
      workspaceRelPath: expectedWsPath,
      staged: false,
      targetTree: "tree-after-turn-0",
      status: "modified",
      additions: 2,
      deletions: 1,
      firstChangedLine: 10,
      isBinary: false,
      isTruncated: false,
      rawSnippet: "",
      hunks: [
        {
          header: "@@ -10,1 +10,2 @@",
          sectionHeading: "",
          oldStart: 10,
          oldCount: 1,
          newStart: 10,
          newCount: 2,
          lines: [
            { type: "del", oldLine: 10, newLine: null, text: "old();" },
            { type: "add", oldLine: null, newLine: 10, text: "nextA();" },
            { type: "add", oldLine: null, newLine: 11, text: "nextB();" },
          ],
        },
      ],
    });
    const endCaptureSpy = vi.spyOn(mockBridge, "reviewCaptureTrees").mockResolvedValueOnce({
      cwd: "/Users/demo/workspace",
      capturedAtMs: 2000,
      repos: started!.start.map((r, i) => (i === 0 ? { ...r, tree: "tree-after-turn-0" } : r)),
    });

    const finished = await useReviewStore.getState().finishTurnCapture({
      sessionKey: "real-sess-1",
      cwd: "/Users/demo/workspace",
      now: 2000,
    });
    diffSpy.mockRestore();
    fileDiffSpy.mockRestore();
    endCaptureSpy.mockRestore();

    expect(finished?.status).toBe("done");
    expect(finished?.files).toHaveLength(1);
    expect(finished?.files[0].workspaceRelPath).toBe(expectedWsPath);
    expect(storage.has("claude-helm.review.turns")).toBe(true);

    // Provenance lookup works immediately
    const attr = useReviewStore.getState().attributeFile("real-sess-1", expectedWsPath);
    expect(attr.latestTurn?.turnIndex).toBe(0);
  });

  it("tracks read progress and restores with a pre_restore checkpoint", async () => {
    const hunk: GitDiffHunk = {
      header: "@@ -5,2 +5,3 @@",
      sectionHeading: "init()",
      oldStart: 5,
      oldCount: 2,
      newStart: 5,
      newCount: 3,
      lines: [
        { type: "context", oldLine: 5, newLine: 5, text: "function init() {" },
        { type: "add", oldLine: null, newLine: 6, text: "  enableLogs();" },
        { type: "context", oldLine: 6, newLine: 7, text: "}" },
      ],
    };

    // Hunk read progress
    const fp = hunkFingerprint(hunk);
    expect(
      useReviewStore.getState().toggleHunkRead({
        sessionKey: "s-ops",
        workspaceRelPath: "web-console/src/init.ts",
        hunkFingerprint: fp,
        worktreeHash: "blob-1",
        allHunkFingerprints: [fp],
      }),
    ).toBe(true);
    expect(useReviewStore.getState().readProgressBySession["s-ops"]?.["web-console/src/init.ts"]?.fileRead).toBe(true);

    // Manual checkpoint + restore creates pre_restore checkpoint automatically
    const manualCp = await useReviewStore.getState().createManualCheckpoint("/Users/demo/workspace", "s-ops", "保存点 A");
    expect(manualCp?.kind).toBe("manual");
    const unified = useReviewStore.getState().getSessionCheckpoints("s-ops");
    expect(unified.some((c) => c.id === manualCp!.id)).toBe(true);

    const restored = await useReviewStore.getState().restoreCheckpoint("/Users/demo/workspace", "s-ops", unified[0]);
    expect(restored.ok).toBe(true);
    expect(restored.preRestoreCheckpoint?.kind).toBe("pre_restore");
    expect(
      useReviewStore.getState().checkpointsBySession["s-ops"]?.some((c) => c.kind === "pre_restore"),
    ).toBe(true);
  });
});

describe("useApp scope reveal, fullscreen main selection, and side-chat init gate", () => {
  it("tracks review reveal scopes and waits for explicit provenance jumps before scrolling chat", async () => {
    useApp.getState().newChat("/Users/demo/workspace");
    const tabId = useApp.getState().activeTabId!;

    useApp.getState().openReviewInWorkbench({ tabId, filePath: "src/App.tsx", turnKey: `${tabId}#0` });
    expect(useApp.getState().rightPanels[tabId].reviewRevealRequest).toMatchObject({
      filePath: "src/App.tsx",
      turnKey: `${tabId}#0`,
      source: "turn",
      scopeHint: "turn",
    });

    useApp.getState().openReviewInWorkbench({
      tabId, filePath: "src/App.tsx", editGroupId: "assistant-1", source: "turn", scopeHint: "turn",
    });
    expect(useApp.getState().rightPanels[tabId].reviewRevealRequest).toMatchObject({
      filePath: "src/App.tsx", editGroupId: "assistant-1", scopeHint: "turn",
    });
    expect(useApp.getState().rightPanels[tabId].reviewRevealRequest?.turnKey).toBeUndefined();

    useApp.getState().chooseLauncherEntry("review", tabId);
    expect(useApp.getState().rightPanels[tabId].reviewRevealRequest).toMatchObject({
      source: "launcher",
      scopeHint: "all",
    });

    useApp.getState().openReviewTab(tabId);
    expect(useApp.getState().rightPanels[tabId].reviewRevealRequest).toMatchObject({
      source: "header",
    });

    useApp.getState().setRightPanelFullscreen(true, tabId);
    expect(useApp.getState().rightPanels[tabId].fullscreen).toBe(true);

    // Returning from Global Tasks or Usage to the same session keeps fullscreen Git active.
    useApp.getState().showUsage();
    useApp.getState().selectTab(tabId);
    expect(useApp.getState().tasksOpen).toBe(false);
    expect(useApp.getState().rightPanels[tabId].fullscreenMainActive).toBe(false);

    // Clicking the already-visible session again while in fullscreen Git reveals main chat.
    useApp.getState().selectTab(tabId);
    expect(useApp.getState().rightPanels[tabId].fullscreenMainActive).toBe(true);

    useApp.getState().setRightPanelFullscreen(true, tabId);
    useApp.getState().selectFullscreenMain(tabId);
    expect(useApp.getState().rightPanels[tabId].fullscreen).toBe(true);
    expect(useApp.getState().rightPanels[tabId].fullscreenMainActive).toBe(true);
    expect(useApp.getState().chatScrollRequest).toBeNull();

    useApp.getState().setRightPanelFullscreen(true, tabId);
    const jumped = await useApp.getState().jumpToChatTurn({
      sessionKey: tabId,
      turnIndex: 0,
      userItemId: "i1",
    });
    expect(jumped).toBe(true);
    expect(useApp.getState().rightPanels[tabId].fullscreenMainActive).toBe(true);
    expect(useApp.getState().chatScrollRequest).toMatchObject({
      tabId,
      turnIndex: 0,
      anchorItemId: "i1",
      highlight: true,
    });
  });

  it("waits for Claude init handshake before calling sendUserMessage on a freshly started side-chat session", async () => {
    useApp.setState({
      guard: {
        reachable: true,
        gateOpen: true,
        gateCode: "ok",
        reason: null,
        paused: false,
        exitCountry: "US",
        timezone: "UTC",
        leaseRemainingSec: 300,
        leaseDurationSec: 300,
        guardVersion: "1.0",
        claudeBin: "/usr/local/bin/claude",
        canLaunch: true,
      },
    });
    useApp.getState().newChat("/Users/demo/workspace");
    const mainTabId = useApp.getState().activeTabId!;
    useApp.setState((s) => ({
      tabs: { ...s.tabs, [mainTabId]: { ...s.tabs[mainTabId], harness: "claude" } },
    }));

    let capturedBtwTabId = "";
    const startSpy = vi.spyOn(mockBridge, "startSession").mockImplementationOnce(async (args) => {
      capturedBtwTabId = args.tabId;
      // Deliberately do NOT emit init synchronously, mimicking real Claude CLI startup
    });
    const sendSpy = vi.spyOn(mockBridge, "sendUserMessage").mockResolvedValueOnce(undefined);

    const sendPromise = useApp.getState().sendSideChat("Explain this function", mainTabId);
    await vi.waitFor(() => expect(startSpy).toHaveBeenCalledTimes(1));

    // Must NOT have called sendUserMessage yet while waiting for init!
    await new Promise((r) => setTimeout(r, 40));
    expect(sendSpy).not.toHaveBeenCalled();

    // Now emit init from CLI
    for (const listener of listeners) {
      listener({ tabId: capturedBtwTabId, event: { kind: "init", response: { models: [] } } });
    }
    await sendPromise;

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith(capturedBtwTabId, "Explain this function", []);

    startSpy.mockRestore();
    sendSpy.mockRestore();
    await useApp.getState().stopSideChat(mainTabId);
  });

  it("cancels pending side-chat init wait cleanly when thread is stopped before init arrives", async () => {
    useApp.getState().newChat("/Users/demo/workspace-cancel-test");
    const mainTabId = useApp.getState().activeTabId!;
    useApp.setState((s) => ({
      tabs: { ...s.tabs, [mainTabId]: { ...s.tabs[mainTabId], harness: "claude" } },
    }));

    const startSpy = vi.spyOn(mockBridge, "startSession").mockImplementationOnce(async () => {
      // Never emits init
    });
    const sendSpy = vi.spyOn(mockBridge, "sendUserMessage").mockResolvedValue(undefined);
    const stopSpy = vi.spyOn(mockBridge, "stopSession").mockResolvedValue(undefined);

    const sendPromise = useApp.getState().sendSideChat("Quick question", mainTabId);
    await vi.waitFor(() => expect(startSpy).toHaveBeenCalledTimes(1));

    // Stop the side chat while waiting for init
    await useApp.getState().stopSideChat(mainTabId);
    await sendPromise;

    expect(sendSpy).not.toHaveBeenCalled();
    startSpy.mockRestore();
    sendSpy.mockRestore();
    stopSpy.mockRestore();
  });

  it.each(["direct", "queued", "failed start", "failed capture"])(
    "overlaps the first Git snapshot with startup and only records a successful turn (%s)",
    async (scenario) => {
      const prev = useApp.getState();
      const cwd = "/path/to/workspace";
      useApp.setState({ guardEnabled: false, switchingGuard: false, localClaudeBin: "/example/claude" });
      useApp.getState().newChat(cwd);
      const id = useApp.getState().activeTabId!;
      useApp.setState(s => ({ tabs: { ...s.tabs, [id]: { ...s.tabs[id], harness: "claude" } } }));
      const snapshot: WorkspaceTreeCapture = {
        cwd, capturedAtMs: 1000,
        repos: (scenario === "queued" ? ["a", "b"] : ["."]).map(relPath => ({
          relPath, head: "head", tree: "tree", excludedPaths: [], error: null,
        })),
      };
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const start = vi.spyOn(mockBridge, "startSession").mockImplementationOnce(async () => {
        await gate;
        if (scenario === "failed start") throw new Error("cannot launch");
      });
      const capture = vi.spyOn(mockBridge, "reviewCaptureTrees").mockImplementationOnce(async () => {
        if (scenario === "failed capture") throw new Error("cannot capture");
        return snapshot;
      });
      const send = vi.spyOn(mockBridge, "sendUserMessage").mockResolvedValueOnce(undefined);
      try {
        const app = useApp.getState();
        if (scenario !== "queued") app.setDraft("hello");
        const pending = scenario === "queued" ? app.steerPrompt("hello", id) : app.send();
        await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
        expect(capture).toHaveBeenCalledWith(cwd);
        expect(send).not.toHaveBeenCalled();
        expect(useReviewStore.getState().getSessionTurns(id)).toEqual([]);
        release();
        await pending;
        expect(capture).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledTimes(scenario === "failed start" ? 0 : 1);
        const turns = useReviewStore.getState().getSessionTurns(id);
        if (scenario.startsWith("failed")) {
          expect(turns).toEqual([]);
        } else {
          const user = useApp.getState().tabs[id].chat.items.find(item => item.kind === "user");
          expect(turns).toMatchObject([{ sessionKey: id, userItemId: user?.id, start: snapshot.repos }]);
        }
      } finally {
        release();
        for (const spy of [start, capture, send]) spy.mockRestore();
        useApp.setState(prev);
      }
    },
  );
});
