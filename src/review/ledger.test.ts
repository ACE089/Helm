import { describe, expect, it, vi } from "vitest";
import type { Bridge, GitFileDiff, TreeDiffFiles, TreeFileDiff } from "../bridge/types";
import {
  areTreeCapturesEqual,
  computeDiffFromBaseline,
  computePromptHash,
  computeTurnDiffFiles,
  getSessionBaselineRepos,
  joinWorkspaceRelPath,
  makePromptPreview,
  matchTurnForAssistantGroup,
  normalizeReviewPath,
  pruneTurnsForBudget,
  resolveSessionKey,
} from "./ledger";
import type { Checkpoint, RepoTreeRef, TurnRecord } from "./types";

function makeDiff(filePath: string, additions = 1, deletions = 0, rawSnippet = ""): GitFileDiff {
  return {
    repoRelPath: ".",
    filePath,
    workspaceRelPath: filePath,
    staged: false,
    hunks: [
      {
        header: "@@ -1,1 +1,2 @@",
        sectionHeading: "",
        oldStart: 1,
        oldCount: 1,
        newStart: 1,
        newCount: 2,
        lines: [
          { type: "context", oldLine: 1, newLine: 1, text: "const a = 1;" },
          { type: "add", oldLine: null, newLine: 2, text: `const b = "${filePath}";` },
        ],
      },
    ],
    additions,
    deletions,
    firstChangedLine: 2,
    isBinary: false,
    isTruncated: false,
    rawSnippet,
  };
}

function makeTurn(overrides: Partial<TurnRecord> & { turnIndex: number }): TurnRecord {
  const sessionKey = overrides.sessionKey ?? "sess-1";
  const promptPreview = overrides.promptPreview ?? `Prompt ${overrides.turnIndex}`;
  return {
    key: `${sessionKey}#${overrides.turnIndex}`,
    sessionKey,
    cwd: "/repo",
    userItemId: `u-${overrides.turnIndex}`,
    promptHash: computePromptHash(promptPreview),
    promptPreview,
    status: "done",
    startedAtMs: 1000 + overrides.turnIndex * 100,
    endedAtMs: 1050 + overrides.turnIndex * 100,
    start: [{ relPath: ".", head: "h1", tree: `t-${overrides.turnIndex}`, excludedPaths: [], error: null }],
    end: [{ relPath: ".", head: "h1", tree: `t-${overrides.turnIndex + 1}`, excludedPaths: [], error: null }],
    files: [],
    hunksDropped: false,
    ...overrides,
  };
}

describe("review/ledger helpers", () => {
  it("normalizes and joins paths cleanly", () => {
    expect(normalizeReviewPath("./src//app\\index.ts/")).toBe("src/app/index.ts");
    expect(joinWorkspaceRelPath(".", "src/a.ts")).toBe("src/a.ts");
    expect(joinWorkspaceRelPath("packages/web", "src/a.ts")).toBe("packages/web/src/a.ts");
  });

  it("produces stable prompt hashes and previews", () => {
    expect(computePromptHash("  hello\r\nworld  ")).toBe(computePromptHash("hello\nworld"));
    expect(makePromptPreview("line1\n   line2\t\tline3", 12)).toBe("line1 line2…");
    expect(resolveSessionKey({ id: "tab-1", chat: {} })).toBe("tab-1");
    expect(resolveSessionKey({ id: "tab-1", chat: { sessionId: "sess-9" } })).toBe("sess-9");
  });

  it("compares tree captures across repo order", () => {
    const a: RepoTreeRef[] = [
      { relPath: "api", head: "h1", tree: "t1", excludedPaths: [], error: null },
      { relPath: "web", head: "h2", tree: "t2", excludedPaths: [], error: null },
    ];
    const b: RepoTreeRef[] = [
      { relPath: "web", head: "h2", tree: "t2", excludedPaths: [], error: null },
      { relPath: "api", head: "h1", tree: "t1", excludedPaths: [], error: null },
    ];
    expect(areTreeCapturesEqual(a, b)).toBe(true);
    expect(areTreeCapturesEqual(a, [{ ...b[0], tree: "t3" }, b[1]])).toBe(false);
  });

  it("computes real turn diffs, skips unchanged repos, and respects hunk budget", async () => {
    const reviewTreeDiffFiles = vi.fn<Bridge["reviewTreeDiffFiles"]>(
      async (_cwd, repoRelPath, baseTree, targetTree): Promise<TreeDiffFiles> => ({
        repoRelPath,
        baseTree,
        targetTree: targetTree ?? "t-live",
        files: [
          { path: "a.ts", oldPath: null, status: "modified", additions: 1, deletions: 0, isBinary: false },
          { path: "b.ts", oldPath: null, status: "modified", additions: 1, deletions: 0, isBinary: false },
          { path: "logo.png", oldPath: null, status: "added", additions: null, deletions: null, isBinary: true },
        ],
        truncated: false,
      }),
    );

    const reviewTreeFileDiff = vi.fn<Bridge["reviewTreeFileDiff"]>(
      async (_cwd, repoRelPath, _base, target, filePath): Promise<TreeFileDiff> => ({
        ...makeDiff(filePath, 1, 0, "x".repeat(500)),
        repoRelPath,
        workspaceRelPath: joinWorkspaceRelPath(repoRelPath, filePath),
        targetTree: target ?? "t-live",
        status: "modified",
      }),
    );

    const start: RepoTreeRef[] = [
      { relPath: "unchanged", head: "h0", tree: "same", excludedPaths: [], error: null },
      { relPath: "web", head: "h1", tree: "t-start", excludedPaths: [], error: null },
    ];
    const end: RepoTreeRef[] = [
      { relPath: "unchanged", head: "h0", tree: "same", excludedPaths: [], error: null },
      { relPath: "web", head: "h1", tree: "t-end", excludedPaths: [], error: null },
    ];

    const result = await computeTurnDiffFiles(
      { reviewTreeDiffFiles, reviewTreeFileDiff },
      "/ws",
      start,
      end,
      { maxFilesWithHunks: 1, maxHunkBytesPerTurn: 100_000 },
    );

    // Unchanged repo was skipped
    expect(reviewTreeDiffFiles).toHaveBeenCalledTimes(1);
    expect(reviewTreeDiffFiles).toHaveBeenCalledWith("/ws", "web", "t-start", "t-end");
    // Only 1 non-binary file fetched due to maxFilesWithHunks=1; binary file skipped
    expect(reviewTreeFileDiff).toHaveBeenCalledTimes(1);
    expect(result.files).toHaveLength(3);
    expect(result.files[0].workspaceRelPath).toBe("web/a.ts");
    expect(result.files[0].diff).not.toBeNull();
    expect(result.files[1].diff).toBeNull();
    expect(result.files[2].isBinary).toBe(true);
    expect(result.hunksDropped).toBe(true);
  });

  it("computes baseline diffs across multiple repos", async () => {
    const reviewTreeDiffFiles = vi.fn<Bridge["reviewTreeDiffFiles"]>(
      async (_cwd, repoRelPath, baseTree): Promise<TreeDiffFiles> => ({
        repoRelPath,
        baseTree,
        targetTree: `now-${repoRelPath}`,
        files: [
          { path: "index.ts", oldPath: null, status: "modified", additions: 5, deletions: 2, isBinary: false },
        ],
        truncated: false,
      }),
    );

    const summary = await computeDiffFromBaseline(
      { reviewTreeDiffFiles },
      "/ws",
      [
        { relPath: "api", head: "h1", tree: "t1", excludedPaths: [], error: null },
        { relPath: "web", head: "h2", tree: "t2", excludedPaths: [], error: null },
      ],
      null,
    );

    expect(summary.files).toHaveLength(2);
    expect(summary.files.map((f) => f.workspaceRelPath)).toEqual(["api/index.ts", "web/index.ts"]);
    expect(summary.totalAdditions).toBe(10);
    expect(summary.totalDeletions).toBe(4);
  });

  it("matches turns for live userItemId and history replay promptHash", () => {
    const t0 = makeTurn({ turnIndex: 0, userItemId: "live-u0", promptPreview: "Fix login", promptHash: computePromptHash("Fix login") });
    const t1 = makeTurn({ turnIndex: 1, userItemId: "live-u1", promptPreview: "Add tests", promptHash: computePromptHash("Add tests") });

    expect(matchTurnForAssistantGroup([t0, t1], { userItemId: "live-u1" })?.key).toBe(t1.key);
    expect(
      matchTurnForAssistantGroup([t0, t1], { userItemId: "replayed-id", turnIndex: 1, promptText: "Add tests" })?.key,
    ).toBe(t1.key);
    // When turnIndex shifted in history, promptHash locates the right turn
    expect(
      matchTurnForAssistantGroup([t0, t1], { turnIndex: 0, promptText: "Add tests" })?.key,
    ).toBe(t1.key);
  });

  it("picks earliest valid session baseline between session_start checkpoint and turn 0", () => {
    const t0 = makeTurn({ turnIndex: 0, startedAtMs: 2000 });
    const cp: Checkpoint = {
      id: "cp-0",
      sessionKey: "sess-1",
      cwd: "/repo",
      label: "会话开始",
      kind: "session_start",
      createdAtMs: 1500,
      repos: [{ relPath: ".", head: "h0", tree: "tree-cp0", excludedPaths: [], error: null }],
    };

    expect(getSessionBaselineRepos([t0], [cp])?.[0].tree).toBe("tree-cp0");
    expect(getSessionBaselineRepos([t0], [])?.[0].tree).toBe("t-0");
  });

  it("prunes oldest hunks first before dropping turn records to stay within storage budget", () => {
    const bigDiff0 = makeDiff("a.ts", 10, 0, "A".repeat(4000));
    const bigDiff1 = makeDiff("b.ts", 10, 0, "B".repeat(4000));
    const t0 = makeTurn({
      turnIndex: 0,
      startedAtMs: 1000,
      files: [
        {
          path: "a.ts",
          oldPath: null,
          workspaceRelPath: "a.ts",
          repoRelPath: ".",
          status: "modified",
          additions: 10,
          deletions: 0,
          isBinary: false,
          diff: bigDiff0,
        },
      ],
    });
    const t1 = makeTurn({
      turnIndex: 1,
      startedAtMs: 2000,
      files: [
        {
          path: "b.ts",
          oldPath: null,
          workspaceRelPath: "b.ts",
          repoRelPath: ".",
          status: "modified",
          additions: 10,
          deletions: 0,
          isBinary: false,
          diff: bigDiff1,
        },
      ],
    });

    // Budget fits both turns once t0's big hunk is dropped, while keeping t1's hunk intact
    const pruned = pruneTurnsForBudget({ "sess-1": [t0, t1] }, 6500);
    expect(pruned["sess-1"]).toHaveLength(2);
    expect(pruned["sess-1"][0].files[0].diff).toBeNull();
    expect(pruned["sess-1"][0].hunksDropped).toBe(true);
    expect(pruned["sess-1"][0].start[0].tree).toBe("t-0");
    expect(pruned["sess-1"][1].files[0].diff).not.toBeNull();

    // Very tight budget drops oldest turn record completely
    const tight = pruneTurnsForBudget({ "sess-1": [t0, t1] }, 1200);
    expect(JSON.stringify(tight).length).toBeLessThanOrEqual(1200);
  });
});
