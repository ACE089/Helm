import { describe, expect, it } from "vitest";
import type { GitDiffHunk } from "../bridge/types";
import {
  buildRevertHunkPatch,
  buildUndoHunkPatch,
  computeHunkFingerprints,
  detectHunkOverlapWithLaterTurns,
  hunkFingerprint,
} from "./hunk-ops";
import type { HunkRevertRecord, TurnRecord } from "./types";

const sampleHunk: GitDiffHunk = {
  header: "@@ -10,3 +10,4 @@",
  sectionHeading: "function greet()",
  oldStart: 10,
  oldCount: 3,
  newStart: 10,
  newCount: 4,
  lines: [
    { type: "context", oldLine: 10, newLine: 10, text: "function greet() {" },
    { type: "del", oldLine: 11, newLine: null, text: '  return "hi";' },
    { type: "add", oldLine: null, newLine: 11, text: '  const msg = "hello";' },
    { type: "add", oldLine: null, newLine: 12, text: "  return msg;" },
    { type: "context", oldLine: 12, newLine: 13, text: "}" },
  ],
};

describe("review/hunk-ops", () => {
  it("constructs revert patch and exact reverse undo patch", () => {
    const patch = buildRevertHunkPatch(sampleHunk);
    expect(patch).toEqual({
      find: ["function greet() {", '  const msg = "hello";', "  return msg;", "}"],
      replace: ["function greet() {", '  return "hi";', "}"],
      hintLine: 10,
    });

    const record: HunkRevertRecord = {
      id: "hr-1",
      sessionKey: "s1",
      cwd: "/repo",
      repoRelPath: ".",
      workspaceRelPath: "src/greet.ts",
      patch: patch!,
      appliedAtMs: 1234,
      appliedAtLine: 12,
      label: "@@ -10,3 +10,4 @@",
    };
    const undo = buildUndoHunkPatch(record);
    expect(undo).toEqual({
      find: ["function greet() {", '  return "hi";', "}"],
      replace: ["function greet() {", '  const msg = "hello";', "  return msg;", "}"],
      hintLine: 12,
    });
  });

  it("returns null for pure-deletion hunk without context or no-op hunk", () => {
    const pureDelete: GitDiffHunk = {
      header: "@@ -1,2 +0,0 @@",
      sectionHeading: "",
      oldStart: 1,
      oldCount: 2,
      newStart: 0,
      newCount: 0,
      lines: [
        { type: "del", oldLine: 1, newLine: null, text: "removed 1" },
        { type: "del", oldLine: 2, newLine: null, text: "removed 2" },
      ],
    };
    expect(buildRevertHunkPatch(pureDelete)).toBeNull();

    const noOp: GitDiffHunk = {
      header: "@@ -1,1 +1,1 @@",
      sectionHeading: "",
      oldStart: 1,
      oldCount: 1,
      newStart: 1,
      newCount: 1,
      lines: [{ type: "context", oldLine: 1, newLine: 1, text: "same" }],
    };
    expect(buildRevertHunkPatch(noOp)).toBeNull();
  });

  it("generates stable content fingerprints and disambiguates identical hunks", () => {
    const fp1 = hunkFingerprint(sampleHunk);
    const modified: GitDiffHunk = {
      ...sampleHunk,
      lines: sampleHunk.lines.map((l) =>
        l.type === "add" && l.newLine === 11 ? { ...l, text: '  const msg = "hey";' } : l,
      ),
    };
    expect(hunkFingerprint(modified)).not.toBe(fp1);

    const fps = computeHunkFingerprints([sampleHunk, sampleHunk]);
    expect(fps[0]).toBe(fp1);
    expect(fps[1]).toBe(`${fp1}#1`);
  });

  it("detects overlapping modifications from later turns", () => {
    const makeTurn = (turnIndex: number, hunk: GitDiffHunk): TurnRecord => ({
      key: `s1#${turnIndex}`,
      sessionKey: "s1",
      cwd: "/repo",
      turnIndex,
      userItemId: `u${turnIndex}`,
      promptHash: `h${turnIndex}`,
      promptPreview: `Turn ${turnIndex + 1} edit`,
      status: "done",
      startedAtMs: 1000 + turnIndex * 100,
      endedAtMs: 1050 + turnIndex * 100,
      start: [],
      end: [],
      hunksDropped: false,
      files: [
        {
          path: "src/greet.ts",
          oldPath: null,
          workspaceRelPath: "src/greet.ts",
          repoRelPath: ".",
          status: "modified",
          additions: 1,
          deletions: 1,
          isBinary: false,
          diff: {
            repoRelPath: ".",
            filePath: "src/greet.ts",
            workspaceRelPath: "src/greet.ts",
            staged: false,
            hunks: [hunk],
            additions: 1,
            deletions: 1,
            firstChangedLine: hunk.newStart,
            isBinary: false,
            isTruncated: false,
            rawSnippet: "",
          },
        },
      ],
    });

    const laterOverlapping: GitDiffHunk = {
      header: "@@ -11,2 +11,2 @@",
      sectionHeading: "",
      oldStart: 11,
      oldCount: 2,
      newStart: 11,
      newCount: 2,
      lines: [
        { type: "del", oldLine: 11, newLine: null, text: '  const msg = "hello";' },
        { type: "add", oldLine: null, newLine: 11, text: '  const msg = "hello world";' },
      ],
    };

    const laterDisjoint: GitDiffHunk = {
      header: "@@ -80,2 +80,2 @@",
      sectionHeading: "",
      oldStart: 80,
      oldCount: 2,
      newStart: 80,
      newCount: 2,
      lines: [
        { type: "del", oldLine: 80, newLine: null, text: "export const VERSION = 1;" },
        { type: "add", oldLine: null, newLine: 80, text: "export const VERSION = 2;" },
      ],
    };

    const t0 = makeTurn(0, sampleHunk);
    const t1 = makeTurn(1, laterOverlapping);
    const t2 = makeTurn(2, laterDisjoint);

    // Reverting turn 0's hunk warns about turn 1 (overlapping), ignores turn 2 (disjoint)
    const overlap = detectHunkOverlapWithLaterTurns({
      workspaceRelPath: "src/greet.ts",
      hunk: sampleHunk,
      sourceTurnIndex: 0,
      turns: [t0, t1, t2],
    });
    expect(overlap.hasOverlap).toBe(true);
    expect(overlap.overlappingTurns.map((t) => t.turnIndex)).toEqual([1]);
    expect(overlap.warningText).toContain("第 2 轮");

    // Live working-tree mode (no sourceTurnIndex) flags multi-turn overlap on same region
    const liveOverlap = detectHunkOverlapWithLaterTurns({
      workspaceRelPath: "src/greet.ts",
      hunk: laterOverlapping,
      turns: [t0, t1, t2],
    });
    expect(liveOverlap.hasOverlap).toBe(true);
    expect(liveOverlap.overlappingTurns.map((t) => t.turnIndex)).toEqual([0, 1]);
  });
});
