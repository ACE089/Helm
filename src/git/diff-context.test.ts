import { describe, expect, it } from "vitest";
import type { GitDiffHunk, GitFileDiff, TreeFileDiff } from "../bridge/types";
import { formatGitFileDiffSnippet } from "./commit-message";
import {
  buildExpandedContextLines,
  computeDiffContextGap,
  createDiffContextController,
  DIFF_CONTEXT_EXPAND_STEP,
  isValidContextLinesResponse,
  mergeContextChunk,
  nextContextFetchRange,
  resolveDiffContextSource,
  type GapExpansionState,
} from "./diff-context";

function makeHunk(
  oldStart: number,
  oldCount: number,
  newStart: number,
  newCount: number,
  sectionHeading = "",
): GitDiffHunk {
  return {
    header: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@ ${sectionHeading}`,
    sectionHeading,
    oldStart,
    oldCount,
    newStart,
    newCount,
    lines: [],
  };
}

function makeDiff(overrides: Partial<GitFileDiff> = {}): GitFileDiff {
  return {
    repoRelPath: "app",
    filePath: "src/Demo.java",
    workspaceRelPath: "app/src/Demo.java",
    staged: false,
    hunks: [makeHunk(119, 7, 119, 8, "class Demo"), makeHunk(127, 5, 128, 6, "same decl")],
    additions: 2,
    deletions: 0,
    firstChangedLine: 119,
    isBinary: false,
    isTruncated: false,
    rawSnippet: "@@ -119,7 +119,8 @@ class Demo\n+line",
    ...overrides,
  };
}

describe("diff-context helpers", () => {
  it("computes exact header and inter-hunk gaps using old-side line numbers", () => {
    const h1 = makeHunk(119, 7, 119, 8, "class Demo");
    const h2 = makeHunk(127, 5, 128, 6, "same decl");

    const topGap = computeDiffContextGap(h1, null, 0);
    expect(topGap).toEqual({
      key: "0:1:118",
      direction: "up",
      oldStart: 1,
      oldEnd: 118,
      newStart: 1,
      newEnd: 118,
      count: 118,
    });

    const middleGap = computeDiffContextGap(h2, h1, 1);
    expect(middleGap).toEqual({
      key: "1:126:126",
      direction: "down",
      oldStart: 126,
      oldEnd: 126,
      newStart: 127,
      newEnd: 127,
      count: 1,
    });
  });

  it("handles pure insertion and deletion hunks and rejects inconsistent headers", () => {
    const insertHunk = makeHunk(10, 0, 11, 3);
    const afterInsert = makeHunk(15, 3, 18, 3);
    expect(computeDiffContextGap(insertHunk, null, 0)).toBeNull();
    expect(computeDiffContextGap(afterInsert, insertHunk, 1)).toEqual({
      key: "1:11:14",
      direction: "down",
      oldStart: 11,
      oldEnd: 14,
      newStart: 14,
      newEnd: 17,
      count: 4,
    });

    const deleteHunk = makeHunk(10, 7, 10, 0);
    const afterDelete = makeHunk(20, 3, 14, 3);
    expect(computeDiffContextGap(afterDelete, deleteHunk, 1)).toEqual({
      key: "1:17:19",
      direction: "down",
      oldStart: 17,
      oldEnd: 19,
      newStart: 11,
      newEnd: 13,
      count: 3,
    });

    // Mismatched span lengths are rejected rather than displaying misaligned line numbers.
    const badHunk = makeHunk(20, 2, 30, 2);
    expect(computeDiffContextGap(badHunk, deleteHunk, 1)).toBeNull();
  });

  it("chunks large gaps upward at the header and downward between hunks", () => {
    const bigTop = computeDiffContextGap(makeHunk(451, 5, 451, 5), null, 0)!;
    const firstUp = nextContextFetchRange(bigTop, 0, DIFF_CONTEXT_EXPAND_STEP);
    expect(firstUp).toEqual({ startLine: 251, endLine: 450 });
    const secondUp = nextContextFetchRange(bigTop, 200, DIFF_CONTEXT_EXPAND_STEP);
    expect(secondUp).toEqual({ startLine: 51, endLine: 250 });
    const thirdUp = nextContextFetchRange(bigTop, 400, DIFF_CONTEXT_EXPAND_STEP);
    expect(thirdUp).toEqual({ startLine: 1, endLine: 50 });
    expect(nextContextFetchRange(bigTop, 450, DIFF_CONTEXT_EXPAND_STEP)).toBeNull();

    const mergedUp = mergeContextChunk(bigTop, ["L251", "L252"], ["L249", "L250"]);
    expect(mergedUp).toEqual(["L249", "L250", "L251", "L252"]);

    const partialLines = buildExpandedContextLines(bigTop, ["L449", "L450"]);
    expect(partialLines).toEqual([
      { type: "context", oldLine: 449, newLine: 449, text: "L449" },
      { type: "context", oldLine: 450, newLine: 450, text: "L450" },
    ]);

    const bigMid = computeDiffContextGap(makeHunk(310, 5, 315, 5), makeHunk(10, 5, 15, 5), 1)!;
    expect(nextContextFetchRange(bigMid, 0, 200)).toEqual({ startLine: 15, endLine: 214 });
    expect(nextContextFetchRange(bigMid, 200, 200)).toEqual({ startLine: 215, endLine: 309 });
    expect(mergeContextChunk(bigMid, ["L15"], ["L16"])).toEqual(["L15", "L16"]);

    const midLines = buildExpandedContextLines(bigMid, ["L15", "L16"]);
    expect(midLines).toEqual([
      { type: "context", oldLine: 15, newLine: 20, text: "L15" },
      { type: "context", oldLine: 16, newLine: 21, text: "L16" },
    ]);
  });

  it("never falls back to working tree for historical snapshots and keeps commit snippets minimal", () => {
    const oid = "1111111111111111111111111111111111111111";
    const snapshotWithoutBase = makeDiff({ oldBlobOid: oid });
    expect(
      resolveDiffContextSource(snapshotWithoutBase, {
        readOnlySnapshot: true,
        isUntracked: false,
      }),
    ).toBeNull();

    const treeDiff: TreeFileDiff = {
      ...makeDiff({ oldBlobOid: oid, oldPath: "src/OldDemo.java" }),
      baseTree: "aaaaaaa1111111",
      targetTree: "bbbbbbb2222222",
      status: "renamed",
    };
    expect(
      resolveDiffContextSource(treeDiff, {
        readOnlySnapshot: true,
        isUntracked: false,
      }),
    ).toEqual({
      source: { kind: "tree", baseTree: "aaaaaaa1111111", oldPath: "src/OldDemo.java" },
      expectedOldBlobOid: oid,
    });

    // Cached historical diff with fallbackSource still resolves to its tree.
    expect(
      resolveDiffContextSource(snapshotWithoutBase, {
        readOnlySnapshot: true,
        isUntracked: false,
        fallbackSource: { kind: "tree", baseTree: "ccccccc3333333", oldPath: null },
      }),
    ).toEqual({
      source: { kind: "tree", baseTree: "ccccccc3333333", oldPath: null },
      expectedOldBlobOid: oid,
    });

    // Commit generation snippet ignores oldBlobOid / oldPath metadata.
    const snippet = formatGitFileDiffSnippet(makeDiff({ oldBlobOid: oid, oldPath: "src/OldDemo.java" }));
    expect(snippet).not.toContain(oid);
    expect(snippet).toBe(formatGitFileDiffSnippet(makeDiff()));
  });

  it("cancels in-flight load-more when collapsed and rejects short or shifted reads", async () => {
    const gap = computeDiffContextGap(makeHunk(21, 3, 21, 3), null, 0)!; // 20 lines

    let resolveSecond!: (val: { startLine: number; endLine: number; lines: string[] }) => void;
    let callCount = 0;
    let latestGaps: Record<string, GapExpansionState> = {};

    const controller = createDiffContextController({
      step: 10,
      onChange: (next) => {
        latestGaps = next;
      },
      fetchLines: (range) => {
        callCount += 1;
        if (callCount === 1) {
          return Promise.resolve({
            startLine: range.startLine,
            endLine: range.endLine,
            lines: Array.from({ length: 10 }, (_, i) => `L${range.startLine + i}`),
          });
        }
        return new Promise((resolve) => {
          resolveSecond = resolve;
        });
      },
    });

    // First chunk loads lines 11..20.
    await controller.expandGap(gap);
    expect(latestGaps[gap.key]?.expanded).toBe(true);
    expect(latestGaps[gap.key]?.lines).toHaveLength(10);

    // Trigger load-more (lines 1..10), then collapse before the promise resolves.
    const pendingLoadMore = controller.expandGap(gap);
    expect(latestGaps[gap.key]?.loading).toBe(true);

    controller.collapseGap(gap.key);
    expect(latestGaps[gap.key]?.expanded).toBe(false);
    expect(latestGaps[gap.key]?.loading).toBe(false);

    // Resolving the stale load-more promise must NOT auto-re-expand or mutate lines.
    resolveSecond({
      startLine: 1,
      endLine: 10,
      lines: Array.from({ length: 10 }, (_, i) => `L${i + 1}`),
    });
    await pendingLoadMore;
    expect(latestGaps[gap.key]?.expanded).toBe(false);
    expect(latestGaps[gap.key]?.lines).toHaveLength(10);

    // Short / shifted responses are rejected instead of drifting line numbers.
    expect(
      isValidContextLinesResponse(
        { startLine: 1, endLine: 10 },
        { startLine: 1, endLine: 8, lines: Array.from({ length: 8 }, () => "x") },
      ),
    ).toBe(false);

    let shortReadState: Record<string, GapExpansionState> = {};
    const shortController = createDiffContextController({
      step: 10,
      onChange: (next) => {
        shortReadState = next;
      },
      fetchLines: async () => ({
        startLine: 11,
        endLine: 15,
        lines: ["a", "b", "c", "d", "e"],
      }),
    });
    await shortController.expandGap(gap);
    expect(shortReadState[gap.key]?.expanded).toBe(false);
    expect(shortReadState[gap.key]?.lines).toHaveLength(0);
    expect(shortReadState[gap.key]?.error).toContain("不一致");
  });
});
