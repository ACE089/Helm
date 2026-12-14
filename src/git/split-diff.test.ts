import { describe, expect, it } from "vitest";
import type { GitDiffHunk } from "../bridge/types";
import { buildSplitDiffRows } from "./split-diff";

function makeHunk(lines: GitDiffHunk["lines"]): GitDiffHunk {
  return {
    header: "@@ -1,1 +1,1 @@",
    sectionHeading: "",
    oldStart: 1,
    oldCount: 1,
    newStart: 1,
    newCount: 1,
    lines,
  };
}

describe("buildSplitDiffRows", () => {
  it("aligns context lines on both sides", () => {
    const rows = buildSplitDiffRows(
      makeHunk([
        { type: "context", oldLine: 10, newLine: 10, text: "const a = 1;" },
        { type: "context", oldLine: 11, newLine: 11, text: "const b = 2;" },
      ]),
    );
    expect(rows).toEqual([
      {
        left: { lineNum: 10, text: "const a = 1;", kind: "context" },
        right: { lineNum: 10, text: "const a = 1;", kind: "context" },
      },
      {
        left: { lineNum: 11, text: "const b = 2;", kind: "context" },
        right: { lineNum: 11, text: "const b = 2;", kind: "context" },
      },
    ]);
  });

  it("pairs contiguous del and add runs and pads shorter side with empty", () => {
    const rows = buildSplitDiffRows(
      makeHunk([
        { type: "context", oldLine: 1, newLine: 1, text: "header" },
        { type: "del", oldLine: 2, newLine: null, text: "old 1" },
        { type: "del", oldLine: 3, newLine: null, text: "old 2" },
        { type: "add", oldLine: null, newLine: 2, text: "new 1" },
        { type: "add", oldLine: null, newLine: 3, text: "new 2" },
        { type: "add", oldLine: null, newLine: 4, text: "new 3" },
        { type: "context", oldLine: 4, newLine: 5, text: "footer" },
      ]),
    );

    expect(rows).toEqual([
      {
        left: { lineNum: 1, text: "header", kind: "context" },
        right: { lineNum: 1, text: "header", kind: "context" },
      },
      {
        left: { lineNum: 2, text: "old 1", kind: "del" },
        right: { lineNum: 2, text: "new 1", kind: "add" },
      },
      {
        left: { lineNum: 3, text: "old 2", kind: "del" },
        right: { lineNum: 3, text: "new 2", kind: "add" },
      },
      {
        left: { lineNum: null, text: "", kind: "empty" },
        right: { lineNum: 4, text: "new 3", kind: "add" },
      },
      {
        left: { lineNum: 4, text: "footer", kind: "context" },
        right: { lineNum: 5, text: "footer", kind: "context" },
      },
    ]);
  });

  it("handles pure deletions and pure additions", () => {
    const rows = buildSplitDiffRows(
      makeHunk([
        { type: "del", oldLine: 5, newLine: null, text: "removed" },
        { type: "context", oldLine: 6, newLine: 5, text: "keep" },
        { type: "add", oldLine: null, newLine: 6, text: "added" },
      ]),
    );

    expect(rows).toEqual([
      {
        left: { lineNum: 5, text: "removed", kind: "del" },
        right: { lineNum: null, text: "", kind: "empty" },
      },
      {
        left: { lineNum: 6, text: "keep", kind: "context" },
        right: { lineNum: 5, text: "keep", kind: "context" },
      },
      {
        left: { lineNum: null, text: "", kind: "empty" },
        right: { lineNum: 6, text: "added", kind: "add" },
      },
    ]);
  });

  it("handles empty hunk", () => {
    expect(buildSplitDiffRows(makeHunk([]))).toEqual([]);
  });
});
