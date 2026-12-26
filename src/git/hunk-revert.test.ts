import { describe, expect, it } from "vitest";
import type { GitDiffHunk } from "../bridge/types";
import {
  applyDiffRunEdit,
  extractSplitEditableRuns,
  extractUnifiedEditableRuns,
} from "./diff-inline-edit";
import {
  applyRevertHunk,
  computeFileGutterMarkers,
  resolveRepoForWorkspaceFile,
} from "./hunk-revert";
import { buildSplitDiffRows } from "./split-diff";

describe("hunk-revert and diff-inline-edit", () => {
  it("reverts a modified hunk cleanly while preserving trailing newline", () => {
    const file = ["line 1", "line 2 edited", "line 3 added", "line 4", ""].join("\n");
    const hunk: GitDiffHunk = {
      header: "@@ -1,3 +1,4 @@",
      sectionHeading: "",
      oldStart: 1,
      oldCount: 3,
      newStart: 1,
      newCount: 4,
      lines: [
        { type: "context", oldLine: 1, newLine: 1, text: "line 1" },
        { type: "del", oldLine: 2, newLine: null, text: "line 2 old" },
        { type: "add", oldLine: null, newLine: 2, text: "line 2 edited" },
        { type: "add", oldLine: null, newLine: 3, text: "line 3 added" },
        { type: "context", oldLine: 3, newLine: 4, text: "line 4" },
      ],
    };

    const res = applyRevertHunk(file, hunk);
    expect(res).toEqual({
      ok: true,
      text: ["line 1", "line 2 old", "line 4", ""].join("\n"),
    });
  });

  it("reverts pure deletion hunks at top or middle and refuses drifted files", () => {
    const file = "stay 1\nstay 2\n";
    const pureDel: GitDiffHunk = {
      header: "@@ -2,2 +1,0 @@",
      sectionHeading: "",
      oldStart: 2,
      oldCount: 2,
      newStart: 1,
      newCount: 0,
      lines: [
        { type: "del", oldLine: 2, newLine: null, text: "removed a" },
        { type: "del", oldLine: 3, newLine: null, text: "removed b" },
      ],
    };
    expect(applyRevertHunk(file, pureDel)).toEqual({
      ok: true,
      text: "stay 1\nremoved a\nremoved b\nstay 2\n",
    });

    const driftedHunk: GitDiffHunk = {
      header: "@@ -1,1 +1,1 @@",
      sectionHeading: "",
      oldStart: 1,
      oldCount: 1,
      newStart: 1,
      newCount: 1,
      lines: [
        { type: "del", oldLine: 1, newLine: null, text: "old" },
        { type: "add", oldLine: null, newLine: 1, text: "mismatch" },
      ],
    };
    const drifted = applyRevertHunk(file, driftedHunk);
    expect(drifted.ok).toBe(false);
  });

  it("resolves owning repo across single-repo and multi-repo (including nested) workspaces", () => {
    expect(resolveRepoForWorkspaceFile("src/main.ts", ["."])).toEqual({
      repoRelPath: ".",
      filePath: "src/main.ts",
    });
    expect(
      resolveRepoForWorkspaceFile("services/api/src/index.ts", ["services", "services/api", "web"]),
    ).toEqual({
      repoRelPath: "services/api",
      filePath: "src/index.ts",
    });
    expect(resolveRepoForWorkspaceFile("other/file.ts", ["web"])).toBeNull();
  });

  it("computes add/modify/delete file gutter markers from Git diff hunks", () => {
    const hunks: GitDiffHunk[] = [
      {
        header: "@@ -1,5 +1,6 @@",
        sectionHeading: "",
        oldStart: 1,
        oldCount: 5,
        newStart: 1,
        newCount: 6,
        lines: [
          { type: "context", oldLine: 1, newLine: 1, text: "a" },
          { type: "del", oldLine: 2, newLine: null, text: "b-old" },
          { type: "add", oldLine: null, newLine: 2, text: "b-new" },
          { type: "context", oldLine: 3, newLine: 3, text: "c" },
          { type: "add", oldLine: null, newLine: 4, text: "d-added" },
          { type: "add", oldLine: null, newLine: 5, text: "e-added" },
          { type: "del", oldLine: 4, newLine: null, text: "deleted-only" },
          { type: "context", oldLine: 5, newLine: 6, text: "f" },
        ],
      },
    ];
    const model = computeFileGutterMarkers(hunks);
    expect(model.modifyLines).toEqual([2]);
    expect(model.addLines).toEqual([4, 5]);
    expect(model.deleteLines).toEqual([6]);
    expect(model.byLine.get(2)?.oldLines).toEqual(["b-old"]);
    expect(model.byLine.get(6)?.kind).toBe("delete");
    expect(model.byLine.get(6)?.oldLines).toEqual(["deleted-only"]);
  });

  it("extracts contiguous editable diff runs and updates full text + downstream hunks on edit", () => {
    const hunk1: GitDiffHunk = {
      header: "@@ -1,3 +1,3 @@",
      sectionHeading: "",
      oldStart: 1,
      oldCount: 3,
      newStart: 1,
      newCount: 3,
      lines: [
        { type: "context", oldLine: 1, newLine: 1, text: "const a = 1;" },
        { type: "del", oldLine: 2, newLine: null, text: "const b = 2;" },
        { type: "add", oldLine: null, newLine: 2, text: "const b = 20;" },
        { type: "context", oldLine: 3, newLine: 3, text: "const c = 3;" },
      ],
    };
    const hunk2: GitDiffHunk = {
      header: "@@ -6,1 +6,1 @@",
      sectionHeading: "",
      oldStart: 6,
      oldCount: 1,
      newStart: 6,
      newCount: 1,
      lines: [{ type: "add", oldLine: null, newLine: 6, text: "export default c;" }],
    };

    const unifiedRuns = extractUnifiedEditableRuns(0, hunk1.lines);
    expect(unifiedRuns).toHaveLength(2);
    expect(unifiedRuns[0]).toMatchObject({ startLine: 1, endLine: 1, text: "const a = 1;" });
    expect(unifiedRuns[1]).toMatchObject({
      startLine: 2,
      endLine: 3,
      text: "const b = 20;\nconst c = 3;",
    });

    const splitRows = buildSplitDiffRows(hunk1);
    const splitRuns = extractSplitEditableRuns(0, splitRows);
    expect(splitRuns).toHaveLength(1);
    expect(splitRuns[0]).toMatchObject({
      startLine: 1,
      endLine: 3,
      text: "const a = 1;\nconst b = 20;\nconst c = 3;",
    });

    const fullText = [
      "const a = 1;",
      "const b = 20;",
      "const c = 3;",
      "const d = 4;",
      "const e = 5;",
      "export default c;",
      "",
    ].join("\n");

    const edited = applyDiffRunEdit(
      fullText,
      [hunk1, hunk2],
      0,
      2,
      3,
      "const b = 200;\nconst extra = 99;\nconst c = 3;",
    );
    expect(edited).not.toBeNull();
    expect(edited!.lineDelta).toBe(1);
    expect(edited!.fullText).toContain("const b = 200;\nconst extra = 99;\nconst c = 3;");
    // Downstream hunk line numbers shift cleanly by +1
    expect(edited!.hunks[1].newStart).toBe(7);
    expect(edited!.hunks[1].lines[0].newLine).toBe(7);
    // Unchanged context line `const c = 3;` stays context while edited/added lines are `add`
    expect(edited!.hunks[0].lines.find((l) => l.text === "const extra = 99;")?.type).toBe("add");
  });
});
