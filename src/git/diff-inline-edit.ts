import type { GitDiffHunk, GitDiffLine } from "../bridge/types";
import type { SplitDiffRow } from "./split-diff";

export interface EditableDiffRun {
  /** Unique key identifying this contiguous editable run within the hunk */
  runId: string;
  hunkIdx: number;
  /** First index in the rendered row/line array */
  rowStart: number;
  /** Exclusive end index in the rendered row/line array */
  rowEnd: number;
  /** First 1-based new-file line number covered by this run */
  startLine: number;
  /** Inclusive last 1-based new-file line number covered by this run */
  endLine: number;
  /** Joined LF text of this contiguous run */
  text: string;
}

/**
 * Partition unified diff lines into contiguous editable runs (context + add lines,
 * separated only by deleted lines).
 */
export function extractUnifiedEditableRuns(
  hunkIdx: number,
  lines: readonly GitDiffLine[],
): EditableDiffRun[] {
  const runs: EditableDiffRun[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].type === "del" || lines[i].newLine === null) {
      i += 1;
      continue;
    }
    const rowStart = i;
    const startLine = lines[i].newLine!;
    let expected = startLine;
    const texts: string[] = [];
    while (
      i < lines.length &&
      lines[i].type !== "del" &&
      lines[i].newLine === expected
    ) {
      texts.push(lines[i].text);
      expected += 1;
      i += 1;
    }
    const endLine = expected - 1;
    runs.push({
      runId: `u:${hunkIdx}:${rowStart}`,
      hunkIdx,
      rowStart,
      rowEnd: i,
      startLine,
      endLine,
      text: texts.join("\n"),
    });
  }
  return runs;
}

/**
 * Partition split diff right-side cells into contiguous editable runs (context + add cells,
 * separated only by empty deletion-padding cells).
 */
export function extractSplitEditableRuns(
  hunkIdx: number,
  rows: readonly SplitDiffRow[],
): EditableDiffRun[] {
  const runs: EditableDiffRun[] = [];
  let i = 0;
  while (i < rows.length) {
    const cell = rows[i].right;
    if (cell.kind === "empty" || cell.lineNum === null) {
      i += 1;
      continue;
    }
    const rowStart = i;
    const startLine = cell.lineNum;
    let expected = startLine;
    const texts: string[] = [];
    while (
      i < rows.length &&
      rows[i].right.kind !== "empty" &&
      rows[i].right.lineNum === expected
    ) {
      texts.push(rows[i].right.text);
      expected += 1;
      i += 1;
    }
    const endLine = expected - 1;
    runs.push({
      runId: `s:${hunkIdx}:${rowStart}`,
      hunkIdx,
      rowStart,
      rowEnd: i,
      startLine,
      endLine,
      text: texts.join("\n"),
    });
  }
  return runs;
}

export interface DiffRunEditResult {
  fullText: string;
  hunks: GitDiffHunk[];
  lineDelta: number;
}

/**
 * Apply an in-place edit to a contiguous range of new-file lines `[startLine, endLine]` (1-based inclusive)
 * inside `fullText` and update `hunks` cleanly in-memory so line numbers, syntax highlighting,
 * and subsequent hunks stay perfectly synchronized as the user types.
 */
export function applyDiffRunEdit(
  fullTextLf: string,
  hunks: readonly GitDiffHunk[],
  hunkIdx: number,
  startLine: number,
  endLine: number,
  nextRunText: string,
): DiffRunEditResult | null {
  if (startLine < 1 || endLine < startLine) return null;
  const hasTrailingNewline = fullTextLf.endsWith("\n");
  const body = hasTrailingNewline ? fullTextLf.slice(0, -1) : fullTextLf;
  const fileLines = fullTextLf.length === 0 ? [""] : body.split("\n");

  const startIdx = startLine - 1;
  const oldCount = endLine - startLine + 1;
  if (startIdx + oldCount > fileLines.length) return null;

  const replacementLines = nextRunText.split("\n");
  const lineDelta = replacementLines.length - oldCount;

  const nextFileLines = [
    ...fileLines.slice(0, startIdx),
    ...replacementLines,
    ...fileLines.slice(startIdx + oldCount),
  ];
  const nextFullText =
    nextFileLines.length === 0
      ? ""
      : nextFileLines.join("\n") + (hasTrailingNewline ? "\n" : "");

  const nextHunks: GitDiffHunk[] = hunks.map((hunk, idx) => {
    if (idx < hunkIdx) return hunk;
    if (idx > hunkIdx) {
      return {
        ...hunk,
        newStart: Math.max(1, hunk.newStart + lineDelta),
        lines: hunk.lines.map((line) =>
          line.newLine !== null ? { ...line, newLine: Math.max(1, line.newLine + lineDelta) } : line,
        ),
      };
    }

    // Rebuild the edited hunk by replacing the lines in `[startLine, endLine]` with `replacementLines`.
    const updatedLines: GitDiffLine[] = [];
    const oldLinesInRange: GitDiffLine[] = [];
    let replaced = false;

    for (const line of hunk.lines) {
      if (
        line.type !== "del" &&
        line.newLine !== null &&
        line.newLine >= startLine &&
        line.newLine <= endLine
      ) {
        oldLinesInRange.push(line);
        if (!replaced) {
          replaced = true;
          for (let k = 0; k < replacementLines.length; k += 1) {
            const newText = replacementLines[k];
            const prevCorresponding = oldLinesInRange[k];
            // Wait until loop finishes to compare accurately? Compare directly against hunk's matching index below.
            updatedLines.push({
              type: prevCorresponding && prevCorresponding.type === "context" && prevCorresponding.text === newText
                ? "context"
                : "add",
              oldLine: prevCorresponding?.oldLine ?? null,
              newLine: startLine + k,
              text: newText,
            });
          }
        }
        continue;
      }
      if (line.newLine !== null && line.newLine > endLine) {
        updatedLines.push({ ...line, newLine: line.newLine + lineDelta });
      } else {
        updatedLines.push(line);
      }
    }

    // Second pass: preserve exact context/oldLine metadata for lines inside the replaced range that stayed unchanged.
    if (replaced && oldLinesInRange.length > 0) {
      let repCursor = 0;
      for (let i = 0; i < updatedLines.length && repCursor < replacementLines.length; i += 1) {
        const line = updatedLines[i];
        if (line.type !== "del" && line.newLine === startLine + repCursor) {
          const orig = oldLinesInRange[repCursor];
          if (orig && orig.type === "context" && orig.text === line.text) {
            updatedLines[i] = { ...orig, newLine: startLine + repCursor };
          } else {
            updatedLines[i] = {
              type: "add",
              oldLine: null,
              newLine: startLine + repCursor,
              text: line.text,
            };
          }
          repCursor += 1;
        }
      }
    }

    return {
      ...hunk,
      newCount: Math.max(0, hunk.newCount + lineDelta),
      lines: updatedLines,
    };
  });

  return { fullText: nextFullText, hunks: nextHunks, lineDelta };
}
