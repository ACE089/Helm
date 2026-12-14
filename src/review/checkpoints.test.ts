import { describe, expect, it, vi } from "vitest";
import type { Bridge, TreeDiffFiles, TreeRestoreResult, WorkspaceTreeCapture } from "../bridge/types";
import {
  buildRestorePreview,
  executeRestoreCheckpoint,
  listSessionCheckpoints,
  type UnifiedCheckpoint,
} from "./checkpoints";
import type { Checkpoint, TurnRecord } from "./types";

describe("review/checkpoints", () => {
  it("combines explicit checkpoints and implicit turn_start checkpoints sorted newest-first", () => {
    const explicit: Checkpoint[] = [
      {
        id: "cp-start",
        sessionKey: "s1",
        cwd: "/ws",
        label: "会话开始",
        kind: "session_start",
        createdAtMs: 1000,
        repos: [{ relPath: ".", head: "h1", tree: "t0", excludedPaths: [], error: null }],
      },
      {
        id: "cp-manual",
        sessionKey: "s1",
        cwd: "/ws",
        label: "重构前",
        kind: "manual",
        createdAtMs: 3000,
        repos: [{ relPath: ".", head: "h1", tree: "t2", excludedPaths: [], error: null }],
      },
    ];
    const turns: TurnRecord[] = [
      {
        key: "s1#0",
        sessionKey: "s1",
        cwd: "/ws",
        turnIndex: 0,
        userItemId: "u0",
        promptHash: "h0",
        promptPreview: "Implement feature",
        status: "done",
        startedAtMs: 2000,
        endedAtMs: 2500,
        start: [{ relPath: ".", head: "h1", tree: "t1", excludedPaths: [], error: null }],
        end: [{ relPath: ".", head: "h1", tree: "t2", excludedPaths: [], error: null }],
        files: [],
        hunksDropped: false,
      },
    ];

    const unified = listSessionCheckpoints(explicit, turns);
    expect(unified.map((c) => [c.id, c.kind])).toEqual([
      ["cp-manual", "manual"],
      ["turn-start:s1#0", "turn_start"],
      ["cp-start", "session_start"],
    ]);
  });

  it("classifies restore preview files into later AI turns vs outside/manual edits", async () => {
    const turn1: TurnRecord = {
      key: "s1#1",
      sessionKey: "s1",
      cwd: "/ws",
      turnIndex: 1,
      userItemId: "u1",
      promptHash: "p1",
      promptPreview: "Refactor auth",
      status: "done",
      startedAtMs: 2000,
      endedAtMs: 2500,
      start: [{ relPath: ".", head: "h1", tree: "t-cp", excludedPaths: [], error: null }],
      end: [{ relPath: ".", head: "h1", tree: "t-turn1-end", excludedPaths: [], error: null }],
      hunksDropped: false,
      files: [
        {
          path: "src/auth.ts",
          oldPath: null,
          workspaceRelPath: "src/auth.ts",
          repoRelPath: ".",
          status: "modified",
          additions: 12,
          deletions: 4,
          isBinary: false,
          diff: null,
        },
        {
          path: "src/mixed.ts",
          oldPath: null,
          workspaceRelPath: "src/mixed.ts",
          repoRelPath: ".",
          status: "modified",
          additions: 3,
          deletions: 1,
          isBinary: false,
          diff: null,
        },
      ],
    };

    const reviewTreeDiffFiles = vi.fn<Bridge["reviewTreeDiffFiles"]>(
      async (_cwd, repoRelPath, baseTree, targetTree): Promise<TreeDiffFiles> => {
        if (baseTree === "t-cp" && targetTree === null) {
          return {
            repoRelPath,
            baseTree,
            targetTree: "t-now",
            truncated: false,
            files: [
              { path: "src/auth.ts", oldPath: null, status: "modified", additions: 12, deletions: 4, isBinary: false },
              { path: "src/mixed.ts", oldPath: null, status: "modified", additions: 8, deletions: 1, isBinary: false },
              { path: "notes.md", oldPath: null, status: "added", additions: 5, deletions: 0, isBinary: false },
            ],
          };
        }
        if (baseTree === "t-turn1-end" && targetTree === "t-now") {
          // User manually edited src/mixed.ts and created notes.md after turn 1 ended
          return {
            repoRelPath,
            baseTree,
            targetTree: "t-now",
            truncated: false,
            files: [
              { path: "src/mixed.ts", oldPath: null, status: "modified", additions: 5, deletions: 0, isBinary: false },
              { path: "notes.md", oldPath: null, status: "added", additions: 5, deletions: 0, isBinary: false },
            ],
          };
        }
        return { repoRelPath, baseTree, targetTree: targetTree ?? "t-now", truncated: false, files: [] };
      },
    );

    const checkpoint: UnifiedCheckpoint = {
      id: "turn-start:s1#1",
      sessionKey: "s1",
      cwd: "/ws",
      label: "第 2 轮前",
      kind: "turn_start",
      createdAtMs: 2000,
      turnIndex: 1,
      turnKey: "s1#1",
      repos: [{ relPath: ".", head: "h1", tree: "t-cp", excludedPaths: [], error: null }],
    };

    const preview = await buildRestorePreview({ reviewTreeDiffFiles }, "/ws", checkpoint, [turn1]);
    expect(preview.aiTurnFiles.map((f) => f.workspaceRelPath)).toEqual(["src/auth.ts"]);
    expect(preview.outsideTurnFiles.map((f) => f.workspaceRelPath)).toEqual(["src/mixed.ts", "notes.md"]);
    expect(preview.outsideTurnFiles[0].hasOutsideEdits).toBe(true);
    expect(preview.outsideTurnFiles[0].laterTurns).toHaveLength(1);
    expect(preview.outsideTurnFiles[1].laterTurns).toHaveLength(0);
  });

  it("auto-creates a pre_restore safety checkpoint before restoring working files", async () => {
    const callOrder: string[] = [];

    const reviewCaptureTrees = vi.fn<Bridge["reviewCaptureTrees"]>(
      async (cwd): Promise<WorkspaceTreeCapture> => {
        callOrder.push("capture");
        return {
          cwd,
          capturedAtMs: 9000,
          repos: [{ relPath: ".", head: "h1", tree: "t-before-restore", excludedPaths: ["big.bin"], error: null }],
        };
      },
    );

    const reviewRestoreTree = vi.fn<Bridge["reviewRestoreTree"]>(
      async (_cwd, repoRelPath): Promise<TreeRestoreResult> => {
        callOrder.push("restore");
        return {
          ok: true,
          message: "ok",
          repoRelPath,
          safetyTree: "t-safety",
          restored: ["src/a.ts"],
          removed: ["src/new.ts"],
          skipped: [],
        };
      },
    );

    const checkpoint: UnifiedCheckpoint = {
      id: "cp-1",
      sessionKey: "s1",
      cwd: "/ws",
      label: "重构前",
      kind: "manual",
      createdAtMs: 1000,
      repos: [{ relPath: ".", head: "h1", tree: "t-target", excludedPaths: ["big.bin"], error: null }],
    };

    const res = await executeRestoreCheckpoint(
      { reviewCaptureTrees, reviewRestoreTree },
      "/ws",
      "s1",
      checkpoint,
      { now: 9000 },
    );

    expect(callOrder).toEqual(["capture", "restore"]);
    expect(res.ok).toBe(true);
    expect(res.preRestoreCheckpoint).toMatchObject({
      kind: "pre_restore",
      sessionKey: "s1",
      repos: [{ relPath: ".", tree: "t-before-restore" }],
    });
    expect(reviewRestoreTree).toHaveBeenCalledWith("/ws", ".", "t-target", null, ["big.bin"]);
    expect(res.restoredCount).toBe(1);
    expect(res.removedCount).toBe(1);
  });
});
