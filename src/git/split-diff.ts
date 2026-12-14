import type { GitDiffHunk, GitDiffLine } from "../bridge/types";

export interface SplitDiffCell<K extends "context" | "del" | "add" | "empty"> {
  lineNum: number | null;
  text: string;
  kind: K;
}

export interface SplitDiffRow {
  left: SplitDiffCell<"context" | "del" | "empty">;
  right: SplitDiffCell<"context" | "add" | "empty">;
}

const EMPTY_LEFT: SplitDiffCell<"empty"> = { lineNum: null, text: "", kind: "empty" };
const EMPTY_RIGHT: SplitDiffCell<"empty"> = { lineNum: null, text: "", kind: "empty" };

/**
 * Pairs contiguous `del` and `add` runs side-by-side within a diff hunk so
 * two-column diff tables align modified blocks cleanly.
 */
export function buildSplitDiffRows(hunk: Pick<GitDiffHunk, "lines">): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  const lines = hunk.lines;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.type === "context") {
      rows.push({
        left: { lineNum: line.oldLine, text: line.text, kind: "context" },
        right: { lineNum: line.newLine, text: line.text, kind: "context" },
      });
      i += 1;
      continue;
    }

    const dels: GitDiffLine[] = [];
    while (i < lines.length && lines[i].type === "del") {
      dels.push(lines[i]);
      i += 1;
    }

    const adds: GitDiffLine[] = [];
    while (i < lines.length && lines[i].type === "add") {
      adds.push(lines[i]);
      i += 1;
    }

    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k += 1) {
      const delLine = dels[k];
      const addLine = adds[k];
      rows.push({
        left: delLine
          ? { lineNum: delLine.oldLine, text: delLine.text, kind: "del" }
          : EMPTY_LEFT,
        right: addLine
          ? { lineNum: addLine.newLine, text: addLine.text, kind: "add" }
          : EMPTY_RIGHT,
      });
    }
  }

  return rows;
}
