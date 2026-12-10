import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "../bridge/mock";
import type { Bridge, GitDiffHunk, SessionEventPayload } from "../bridge/types";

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

  it("supports per-hunk revert, undo stack, read progress invalidation, since-last-review, and restore with pre_restore checkpoint", async () => {
    const applySpy = vi.spyOn(mockBridge, "reviewApplyHunk").mockResolvedValue({
      ok: true,
      code: "applied",
      message: "ok",
      appliedAtLine: 5,
      nearby: null,
    });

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

    const reverted = await useReviewStore.getState().revertHunk({
      sessionKey: "s-ops",
      cwd: "/Users/demo/workspace",
      repoRelPath: "web-console",
      workspaceRelPath: "web-console/src/init.ts",
      hunk,
    });
    expect(reverted.result.ok).toBe(true);
    expect(reverted.record).not.toBeNull();
    expect(useReviewStore.getState().getHunkRevertStack("s-ops", "web-console/src/init.ts")).toHaveLength(1);

    const undone = await useReviewStore.getState().undoLastHunkRevert("s-ops", "web-console/src/init.ts");
    expect(undone.result.ok).toBe(true);
    expect(undone.undone?.id).toBe(reverted.record?.id);
    expect(useReviewStore.getState().getHunkRevertStack("s-ops")).toHaveLength(0);
    applySpy.mockRestore();

    // Read progress toggle + invalidation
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

    // Since-last-review checkpoint
    const lastRev = await useReviewStore.getState().markReviewCheckpointNow("/Users/demo/workspace", "s-ops");
    expect(lastRev).not.toBeNull();
    const delta = await useReviewStore.getState().computeSinceLastReview("/Users/demo/workspace", "s-ops");
    expect(delta).not.toBeNull();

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

describe("useApp reading bookmark, provenance jump, and side-chat init gate", () => {
  it("saves and restores reading position across fullscreen workbench and jumps to provenance turns", async () => {
    useApp.getState().newChat("/Users/demo/workspace");
    const tabId = useApp.getState().activeTabId!;

    useApp.getState().saveReadingPosition({
      tabId,
      scrollTop: 420,
      anchorItemId: "i5",
      wasFullscreen: false,
      label: "查看 App.tsx 前",
    });
    expect(useApp.getState().readingBookmark).toMatchObject({ tabId, scrollTop: 420, anchorItemId: "i5" });

    useApp.getState().openReviewInWorkbench({ tabId, filePath: "src/App.tsx", turnKey: `${tabId}#0` });
    expect(useApp.getState().rightPanels[tabId].reviewRevealRequest).toMatchObject({
      filePath: "src/App.tsx",
      turnKey: `${tabId}#0`,
      source: "turn",
      scopeHint: "turn",
    });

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

    useApp.getState().returnToReadingPosition();
    expect(useApp.getState().readingBookmark).toBeNull();
    expect(useApp.getState().rightPanels[tabId].fullscreen).toBe(false);
    expect(useApp.getState().rightPanels[tabId].fullscreenMainActive).toBe(true);
    expect(useApp.getState().chatScrollRequest).toMatchObject({
      tabId,
      scrollTop: 420,
      anchorItemId: "i5",
      highlight: false,
    });

    // Provenance jump brings back main chat and requests highlight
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
});
