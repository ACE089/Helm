import type { GitDiffHunk } from "../bridge/types";
import { msg } from "../locale";

export type RevertHunkResult =
  | { ok: true; text: string }
  | { ok: false; reason: string };

export type FileGutterChangeKind = "add" | "modify" | "delete";

export interface FileGutterMarker {
  kind: FileGutterChangeKind;
  hunkIndex: number;
  startLine: number;
  endLine: number;
  oldLines: string[];
}

export interface FileGutterDiffModel {
  byLine: ReadonlyMap<number, FileGutterMarker>;
  addLines: number[];
  modifyLines: number[];
  deleteLines: number[];
  hunks: readonly GitDiffHunk[];
}

function splitPreservingTrailingNewline(lfText: string): {
  lines: string[];
  hasTrailingNewline: boolean;
} {
  if (lfText.length === 0) {
    return { lines: [], hasTrailingNewline: false };
  }
  const hasTrailingNewline = lfText.endsWith("\n");
  const body = hasTrailingNewline ? lfText.slice(0, -1) : lfText;
  return {
    lines: body.split("\n"),
    hasTrailingNewline,
  };
}

/**
 * Safely revert a single Git diff hunk against the current LF-normalized file content.
 * Verifies every context & added line in the hunk matches the working text before splicing.
 */
export function applyRevertHunk(fileTextLf: string, hunk: GitDiffHunk): RevertHunkResult {
  const { lines, hasTrailingNewline } = splitPreservingTrailingNewline(fileTextLf);

  const expectedNewLines: string[] = [];
  const replacementOldLines: string[] = [];
  for (const line of hunk.lines) {
    if (line.type !== "del") expectedNewLines.push(line.text);
    if (line.type !== "add") replacementOldLines.push(line.text);
  }

  let startIdx: number;
  if (expectedNewLines.length === 0) {
    // Pure deletion hunk: unified diff sets `newStart` to the 1-based line immediately
    // preceding the deletion (0 when deleted at the very top of the file).
    startIdx = Math.max(0, Math.min(lines.length, hunk.newStart));
  } else {
    startIdx = Math.max(0, hunk.newStart - 1);
    if (startIdx + expectedNewLines.length > lines.length) {
      return { ok: false, reason: msg("文件内容已变化，请刷新 Diff 后重试") };
    }
    for (let i = 0; i < expectedNewLines.length; i += 1) {
      if (lines[startIdx + i] !== expectedNewLines[i]) {
        return { ok: false, reason: msg("文件内容已变化，请刷新 Diff 后重试") };
      }
    }
  }

  const nextLines = [
    ...lines.slice(0, startIdx),
    ...replacementOldLines,
    ...lines.slice(startIdx + expectedNewLines.length),
  ];

  if (nextLines.length === 0) {
    return { ok: true, text: "" };
  }
  const trailing = hasTrailingNewline || fileTextLf.length === 0 ? "\n" : "";
  return { ok: true, text: nextLines.join("\n") + trailing };
}

/**
 * Resolve a workspace-relative file path to its owning `(repoRelPath, filePath)` pair
 * across both single-repo (`["."]`) and multi-repo workspaces.
 */
export function resolveRepoForWorkspaceFile(
  workspaceRelPath: string,
  repoRelPaths: readonly string[],
): { repoRelPath: string; filePath: string } | null {
  const clean = workspaceRelPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean || repoRelPaths.length === 0) return null;

  const sorted = [...repoRelPaths].sort((a, b) => {
    const na = a === "." ? "" : a;
    const nb = b === "." ? "" : b;
    return nb.length - na.length;
  });

  for (const repoRel of sorted) {
    const norm = repoRel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!norm || norm === ".") {
      return { repoRelPath: ".", filePath: clean };
    }
    if (clean.startsWith(`${norm}/`)) {
      return { repoRelPath: norm, filePath: clean.slice(norm.length + 1) };
    }
  }
  return null;
}

/**
 * Convert Git diff hunks into line-level gutter markers (green add, blue modify, red delete)
 * for the native file viewer gutter and Overview Ruler.
 */
export function computeFileGutterMarkers(hunks: readonly GitDiffHunk[]): FileGutterDiffModel {
  const byLine = new Map<number, FileGutterMarker>();
  const addLines: number[] = [];
  const modifyLines: number[] = [];
  const deleteLines: number[] = [];

  for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex += 1) {
    const hunk = hunks[hunkIndex];
    const lines = hunk.lines;
    let i = 0;
    let lastNewLine = Math.max(1, hunk.newStart);

    while (i < lines.length) {
      if (lines[i].type === "context") {
        if (lines[i].newLine !== null) lastNewLine = lines[i].newLine!;
        i += 1;
        continue;
      }

      const dels: string[] = [];
      while (i < lines.length && lines[i].type === "del") {
        dels.push(lines[i].text);
        i += 1;
      }

      const adds: number[] = [];
      while (i < lines.length && lines[i].type === "add") {
        if (lines[i].newLine !== null) {
          adds.push(lines[i].newLine!);
          lastNewLine = lines[i].newLine!;
        }
        i += 1;
      }

      if (adds.length > 0 && dels.length > 0) {
        const startLine = adds[0];
        const endLine = adds[adds.length - 1];
        const marker: FileGutterMarker = {
          kind: "modify",
          hunkIndex,
          startLine,
          endLine,
          oldLines: dels,
        };
        for (const ln of adds) {
          byLine.set(ln, marker);
          modifyLines.push(ln);
        }
      } else if (adds.length > 0) {
        const startLine = adds[0];
        const endLine = adds[adds.length - 1];
        const marker: FileGutterMarker = {
          kind: "add",
          hunkIndex,
          startLine,
          endLine,
          oldLines: [],
        };
        for (const ln of adds) {
          byLine.set(ln, marker);
          addLines.push(ln);
        }
      } else if (dels.length > 0) {
        const nextNewLine = i < lines.length ? lines[i].newLine : null;
        const anchor = Math.max(1, nextNewLine ?? lastNewLine);
        if (!byLine.has(anchor)) {
          byLine.set(anchor, {
            kind: "delete",
            hunkIndex,
            startLine: anchor,
            endLine: anchor,
            oldLines: dels,
          });
        }
        deleteLines.push(anchor);
      }
    }
  }

  return { byLine, addLines, modifyLines, deleteLines, hunks };
}
