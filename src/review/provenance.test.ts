import { describe, expect, it } from "vitest";
import type { GitDiffHunk, GitFileDiff } from "../bridge/types";
import {
  attributeFileToTurns,
  attributeHunkToTurns,
  lookupTurnChanges,
  lookupTurnsTouchingFile,
} from "./provenance";
import type { TurnRecord } from "./types";

function makeTurn(turnIndex: number, workspaceRelPath: string, hunks: GitDiffHunk[] | null): TurnRecord {
  return {
    key: `sess#${turnIndex}`,
    sessionKey: "sess",
    cwd: "/ws",
    turnIndex,
    userItemId: `u-${turnIndex}`,
    promptHash: `ph-${turnIndex}`,
    promptPreview: `Task #${turnIndex + 1}`,
    status: "done",
    startedAtMs: 1000 + turnIndex * 100,
    endedAtMs: 1050 + turnIndex * 100,
    start: [],
    end: [],
    hunksDropped: hunks === null,
    files: [
      {
        path: workspaceRelPath,
        oldPath: null,
        workspaceRelPath,
        repoRelPath: ".",
        status: "modified",
        additions: 2,
        deletions: 1,
        isBinary: false,
        diff: hunks
          ? {
              repoRelPath: ".",
              filePath: workspaceRelPath,
              workspaceRelPath,
              staged: false,
              hunks,
              additions: 2,
              deletions: 1,
              firstChangedLine: hunks[0]?.newStart ?? 1,
              isBinary: false,
              isTruncated: false,
              rawSnippet: "",
            }
          : null,
      },
    ],
  };
}

describe("review/provenance", () => {
  it("attributes working-tree hunks accurately and ignores lines deleted by later turns", () => {
    const turn0Hunk: GitDiffHunk = {
      header: "@@ -1,1 +1,2 @@",
      sectionHeading: "",
      oldStart: 1,
      oldCount: 1,
      newStart: 1,
      newCount: 2,
      lines: [
        { type: "context", oldLine: 1, newLine: 1, text: "const base = 0;" },
        { type: "add", oldLine: null, newLine: 2, text: "const firstDraft = 1;" },
      ],
    };

    const turn1Hunk: GitDiffHunk = {
      header: "@@ -1,2 +1,2 @@",
      sectionHeading: "",
      oldStart: 1,
      oldCount: 2,
      newStart: 1,
      newCount: 2,
      lines: [
        { type: "del", oldLine: 2, newLine: null, text: "const firstDraft = 1;" },
        { type: "add", oldLine: null, newLine: 2, text: "const finalImpl = 42;" },
      ],
    };

    const turn2Hunk: GitDiffHunk = {
      header: "@@ -50,1 +50,2 @@",
      sectionHeading: "",
      oldStart: 50,
      oldCount: 1,
      newStart: 50,
      newCount: 2,
      lines: [
        { type: "context", oldLine: 50, newLine: 50, text: "// footer" },
        { type: "add", oldLine: null, newLine: 51, text: "export const ok = true;" },
      ],
    };

    const turns = [
      makeTurn(0, "src/app.ts", [turn0Hunk]),
      makeTurn(1, "src/app.ts", [turn1Hunk]),
      makeTurn(2, "src/app.ts", [turn2Hunk]),
    ];

    const workingHunk: GitDiffHunk = {
      header: "@@ -1,1 +1,2 @@",
      sectionHeading: "",
      oldStart: 1,
      oldCount: 1,
      newStart: 1,
      newCount: 2,
      lines: [
        { type: "context", oldLine: 1, newLine: 1, text: "const base = 0;" },
        { type: "add", oldLine: null, newLine: 2, text: "const finalImpl = 42;" },
      ],
    };

    const attributed = attributeHunkToTurns("src/app.ts", workingHunk, turns);
    expect(attributed[0]).toMatchObject({
      turnKey: "sess#1",
      turnIndex: 1,
      userItemId: "u-1",
      confidence: "exact",
      matchedLines: 1,
    });

    // Footer hunk attributes cleanly to turn 2
    const footerAttributed = attributeHunkToTurns("src/app.ts", turn2Hunk, turns);
    expect(footerAttributed).toHaveLength(1);
    expect(footerAttributed[0].turnIndex).toBe(2);
    expect(footerAttributed[0].confidence).toBe("exact");
  });

  it("supports pure-deletion hunks, file-level fallback, and reverse lookups", () => {
    const deleteTurn = makeTurn(0, "src/legacy.ts", [
      {
        header: "@@ -5,2 +5,1 @@",
        sectionHeading: "",
        oldStart: 5,
        oldCount: 2,
        newStart: 5,
        newCount: 1,
        lines: [
          { type: "context", oldLine: 5, newLine: 5, text: "keep();" },
          { type: "del", oldLine: 6, newLine: null, text: "legacyCall();" },
        ],
      },
    ]);
    const droppedTurn = makeTurn(1, "src/legacy.ts", null);

    const pureDelHunk: GitDiffHunk = {
      header: "@@ -5,2 +5,1 @@",
      sectionHeading: "",
      oldStart: 5,
      oldCount: 2,
      newStart: 5,
      newCount: 1,
      lines: [
        { type: "context", oldLine: 5, newLine: 5, text: "keep();" },
        { type: "del", oldLine: 6, newLine: null, text: "legacyCall();" },
      ],
    };

    const res = attributeHunkToTurns("src/legacy.ts", pureDelHunk, [deleteTurn, droppedTurn]);
    expect(res[0]).toMatchObject({ turnIndex: 0, confidence: "exact" });
    expect(res[1]).toMatchObject({ turnIndex: 1, confidence: "file" });

    const fileDiff: GitFileDiff = {
      repoRelPath: ".",
      filePath: "src/legacy.ts",
      workspaceRelPath: "src/legacy.ts",
      staged: false,
      hunks: [pureDelHunk],
      additions: 0,
      deletions: 1,
      firstChangedLine: 5,
      isBinary: false,
      isTruncated: false,
      rawSnippet: "",
    };
    const fileProv = attributeFileToTurns("src/legacy.ts", [deleteTurn, droppedTurn], fileDiff);
    expect(fileProv.turns.map((t) => t.turnIndex)).toEqual([0, 1]);
    expect(fileProv.latestTurn?.turnIndex).toBe(1);

    // Reverse lookup
    const turnChanges = lookupTurnChanges("sess#0", [deleteTurn, droppedTurn]);
    expect(turnChanges?.files[0].workspaceRelPath).toBe("src/legacy.ts");
    expect(lookupTurnsTouchingFile("src/legacy.ts", [deleteTurn, droppedTurn]).map((t) => t.turnIndex)).toEqual([0, 1]);
  });
});
