import { describe, expect, it } from "vitest";
import { createMockBridge } from "../bridge/mock";
import type { MergeConflict, RepoSummary } from "../bridge/types";
import {
  chatPrompt,
  choiceText,
  computeContextFold,
  editsFor,
  findCommonContextEdges,
  MERGE_CONTEXT_EDGE,
  MERGE_CONTEXT_MIN_FOLD,
  mergeText,
  merging,
  parseMerge,
  spliceRawLines,
  splitRawLines,
  stripLineEnding,
} from "./merge";

function conflict(working: string): MergeConflict {
  return { version:"v", base:"base", ours:"ours", theirs:"theirs", hasOurs:true, hasTheirs:true, binary:false, working };
}

describe("merge editor", () => {
  it("keeps automatically merged context, adjacent conflicts, base and final newline", () => {
    const parts = parseMerge(conflict("one\n<<<<<<< HEAD\nA\n||||||| base\nB\n=======\nC\n>>>>>>> origin\n<<<<<<< HEAD\n=======\nD\n>>>>>>> origin\ntail"));
    expect(parts).toHaveLength(4);
    expect(parts[1].base).toBe("B\n");
    expect(parts[2].ours).toBe("");
    expect(choiceText(parts[1],"both")).toBe("A\nC\n");
    const edits = editsFor(parts);
    edits[1] = { choice:"manual", text:"typed" };
    edits[2] = { choice:"theirs", text:parts[2].theirs };
    expect(mergeText(parts,edits,"\n")).toBe("one\ntyped\nD\ntail");
  });

  it("preserves CRLF, custom markers and intentional empty sides", () => {
    const parts=parseMerge(conflict("<<<<<<<<<< a\r\nx\r\n==========\r\n>>>>>>>>>> b\r\nend\r\n"));
    expect(parts[0].ours).toBe("x\r\n");
    expect(parts[0].theirs).toBe("");
    const edits=editsFor(parts);
    expect(mergeText(parts,edits,"\r\n")).toBe("end\r\n");
    edits[0]={choice:"manual",text:"y"};
    expect(mergeText(parts,edits,"\r\n")).toBe("y\r\nend\r\n");
  });

  it("does not silently discard partially edited or malformed conflicts", () => {
    for (const working of ["external edit\n", "<<<<<<< HEAD\nchanged\n", ""]) {
      const parts=parseMerge(conflict(working));
      expect(parts).toHaveLength(1);
      expect(parts[0].initial).toBe(working);
      expect(editsFor(parts)[0].choice).toBeUndefined();
    }
  });

  it("distinguishes an in-progress merge from completed and restore-only states", () => {
    expect(merging({mergeHead:"abc",unstaged:[]} as unknown as RepoSummary)).toBe(true);
    expect(merging({unstaged:[{status:"conflicted"}]} as RepoSummary)).toBe(true);
    expect(merging({unstaged:[]} as unknown as RepoSummary)).toBe(false);
  });

  it("confirms the refreshed merge snapshot in browser preview", async () => {
    const bridge = createMockBridge("merge");
    const cwd = "/path/to/workspace";
    const snapshot = async () => (await bridge.gitWorkspaceSnapshot(cwd)).repos;
    const pending = (await snapshot()).find(merging)!;
    const { relPath } = pending;
    for (const { path } of pending.unstaged) {
      const file = await bridge.gitMerge(cwd, relPath, { kind: "read", path });
      await bridge.gitMerge(cwd, relPath, {
        kind: "resolve", path, version: file!.version, result: { kind: "text", text: "manual\n" },
      });
    }
    const ready = (await snapshot()).find(merging)!;
    expect(ready.indexStamp).toBeTruthy();
    expect(ready.indexStamp).not.toBe(pending.indexStamp);
    await expect(bridge.gitMerge(cwd, relPath, {
      kind: "abort", head: pending.mergeHead!, stamp: pending.indexStamp!,
    })).rejects.toMatchObject({ code: "bad_request" });
    await bridge.gitMerge(cwd, relPath, {
      kind: "finish", head: ready.mergeHead!, stamp: ready.indexStamp!, message: "merge",
    });
    expect((await snapshot()).some(merging)).toBe(false);
  });

  it.each([
    { relPath: ".", paths: ["foo.ts"] },
    { relPath: "packages/app", paths: ["foo.ts", "src/bar.ts"] },
  ])("scopes AI conflict resolution to the selected paths in $relPath", ({ relPath, paths }) => {
    const prompt = chatPrompt({ relPath, branch: "feature" } as RepoSummary, paths);
    expect(prompt).toContain(`仓库 "${relPath}"（feature）`);
    expect(prompt.split("\n\n")[0].split("\n").slice(1)).toEqual(paths.map(path => JSON.stringify(path)));
    expect(prompt).toContain("不要改动其他文件、提交");
  });

  it("folds long unchanged context regions around conflicts and supports progressive expansion", () => {
    // Leading context before first conflict: keep trailing edge visible
    const leading = computeContextFold(100, false, true);
    expect(leading.top).toBeNull();
    expect(leading.hiddenCount).toBe(100 - MERGE_CONTEXT_EDGE);
    expect(leading.bottom).toEqual({ start: 100 - MERGE_CONTEXT_EDGE, end: 100 });

    const leadingMore = computeContextFold(100, false, true, { top: 0, bottom: 40 });
    expect(leadingMore.hiddenCount).toBe(100 - MERGE_CONTEXT_EDGE - 40);
    expect(leadingMore.bottom).toEqual({ start: 100 - MERGE_CONTEXT_EDGE - 40, end: 100 });

    // Trailing context after last conflict: keep leading edge visible
    const trailing = computeContextFold(100, true, false);
    expect(trailing.top).toEqual({ start: 0, end: MERGE_CONTEXT_EDGE });
    expect(trailing.hiddenCount).toBe(100 - MERGE_CONTEXT_EDGE);
    expect(trailing.bottom).toBeNull();

    // Middle context between two conflicts: keep both edges visible
    const middle = computeContextFold(100, true, true);
    expect(middle.top).toEqual({ start: 0, end: MERGE_CONTEXT_EDGE });
    expect(middle.hiddenCount).toBe(100 - 2 * MERGE_CONTEXT_EDGE);
    expect(middle.bottom).toEqual({ start: 100 - MERGE_CONTEXT_EDGE, end: 100 });

    // Short gaps below MERGE_CONTEXT_MIN_FOLD stay fully expanded
    const shortLead = computeContextFold(MERGE_CONTEXT_EDGE + MERGE_CONTEXT_MIN_FOLD - 1, false, true);
    expect(shortLead.hiddenCount).toBe(0);
    expect(shortLead.top).toEqual({ start: 0, end: MERGE_CONTEXT_EDGE + MERGE_CONTEXT_MIN_FOLD - 1 });
    expect(shortLead.bottom).toBeNull();

    // Explicit expand-all shows everything in one slice
    const expanded = computeContextFold(2000, true, true, { top: 0, bottom: 0, all: true });
    expect(expanded.hiddenCount).toBe(0);
    expect(expanded.top).toEqual({ start: 0, end: 2000 });
    expect(expanded.bottom).toBeNull();
  });

  it("splices edited context slices losslessly and detects common untouched edges", () => {
    const raw = splitRawLines("a\r\nb\r\nc\r\nd\r\n");
    expect(raw).toEqual(["a\r\n", "b\r\n", "c\r\n", "d\r\n"]);
    expect(raw.map(stripLineEnding)).toEqual(["a", "b", "c", "d"]);

    // Replacing a middle slice preserves surrounding CRLF lines and appends eol before suffix
    const edited = spliceRawLines(raw, 1, 3, "B1\nB2", "\r\n");
    expect(edited).toBe("a\r\nB1\r\nB2\r\nd\r\n");

    const edges = findCommonContextEdges(raw, splitRawLines(edited));
    expect(edges).toEqual({ prefixLen: 1, suffixLen: 1 });

    // Deleting a slice cleanly removes those lines
    expect(spliceRawLines(raw, 1, 2, "", "\r\n")).toBe("a\r\nc\r\nd\r\n");

    // Replacing the tail without trailing newline does not add an extra newline
    expect(spliceRawLines(splitRawLines("a\nb\nc"), 2, 3, "C", "\n")).toBe("a\nb\nC");
  });
});
