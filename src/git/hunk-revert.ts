import type { GitDiffHunk } from "../bridge/types";
import { computeLineMatches } from "./line-matches";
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
  oldStartLine: number;
  /** Zero-based splice position in the new file, including deletions at either edge. */
  newStartIndex: number;
  oldLines: string[];
  newLines: string[];
  truncated?: boolean;
}

export interface FileGutterDiffModel {
  markers: readonly FileGutterMarker[];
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

function checkedHunkStart(lines: readonly string[], hunk: GitDiffHunk): number | null {
  const start = hunk.newCount === 0 ? hunk.newStart : hunk.newStart - 1;
  if (start < 0 || start > lines.length) return null;
  let cursor = start;
  let oldCount = 0;
  for (const line of hunk.lines) {
    if (line.type !== "del" && lines[cursor++] !== line.text) return null;
    if (line.type !== "add") oldCount++;
  }
  return cursor - start === hunk.newCount && oldCount === hunk.oldCount ? start : null;
}

/** A Git refresh and a working-tree read can finish in either order. */
export function matchesWorkingHunks(text: string, hunks: readonly GitDiffHunk[]): boolean {
  const { lines } = splitPreservingTrailingNewline(text);
  return hunks.every((hunk) => checkedHunkStart(lines, hunk) !== null);
}

/** Validate the full hunk, even when the file gutter only reverts one visible run. */
export function applyRevertHunk(
  fileTextLf: string,
  hunk: GitDiffHunk,
  marker?: FileGutterMarker,
): RevertHunkResult {
  const { lines, hasTrailingNewline } = splitPreservingTrailingNewline(fileTextLf);
  const start = checkedHunkStart(lines, hunk);
  if (start === null || (marker && (
    marker.truncated ||
    marker.newStartIndex < start ||
    marker.newStartIndex + marker.newLines.length > start + hunk.newCount ||
    marker.newLines.some((text, i) => lines[marker.newStartIndex + i] !== text)
  ))) {
    return { ok: false, reason: msg("文件内容已变化，请刷新 Diff 后重试") };
  }
  const index = marker?.newStartIndex ?? start;
  const count = marker?.newLines.length ?? hunk.newCount;
  const replacement = marker?.oldLines ?? hunk.lines.filter((line) => line.type !== "add").map((line) => line.text);
  const nextLines = lines.slice(0, index).concat(replacement, lines.slice(index + count));
  const trailing = nextLines.length && (hasTrailingNewline || !fileTextLf) ? "\n" : "";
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

/** Keep each contiguous change together, independent of Git's context grouping. */
export function computeFileGutterMarkers(hunks: readonly GitDiffHunk[], truncated = false): FileGutterDiffModel {
  const markers: FileGutterMarker[] = [];
  const byLine = new Map<number, FileGutterMarker>();
  const addLines: number[] = [];
  const modifyLines: number[] = [];
  const deleteLines: number[] = [];

  hunks.forEach((hunk, hunkIndex) => {
    const { lines } = hunk;
    let nextIndex = hunk.newCount === 0 ? hunk.newStart : hunk.newStart - 1;
    let i = 0;
    while (i < lines.length) {
      if (lines[i].type === "context") {
        nextIndex = lines[i].newLine ?? nextIndex + 1;
        i++;
        continue;
      }
      const oldStartLine = lines[i].oldLine ?? hunk.oldStart;
      const oldLines: string[] = [];
      const newLines: string[] = [];
      while (lines[i]?.type === "del") oldLines.push(lines[i++].text);
      const newStartIndex = (lines[i]?.newLine ?? nextIndex + 1) - 1;
      while (lines[i]?.type === "add") newLines.push(lines[i++].text);
      nextIndex = newStartIndex + newLines.length;

      const kind = !newLines.length ? "delete" : oldLines.length ? "modify" : "add";
      // A deletion sits above the following line, or below the last preceding
      // line when there is no following context (including zero-context diffs).
      const startLine = kind === "delete" && !lines[i]
        ? Math.max(1, newStartIndex)
        : newStartIndex + 1;
      const endLine = Math.max(startLine, nextIndex);
      const marker: FileGutterMarker = { kind, hunkIndex, startLine, endLine, oldStartLine, newStartIndex, oldLines, newLines };
      if (truncated && hunkIndex === hunks.length - 1 && i === lines.length) marker.truncated = true;
      markers.push(marker);
      const lane = kind === "delete" ? deleteLines : kind === "add" ? addLines : modifyLines;
      for (let n = startLine; n <= endLine; n++) {
        byLine.set(n, marker);
        lane.push(n);
      }
    }
  });
  return { markers, byLine, addLines, modifyLines, deleteLines, hunks };
}

/** Reconstruct the comparison side once, without another Git request while typing. */
export function gutterBaseLines(diskText: string, model: FileGutterDiffModel | null): string[] | null {
  const { lines } = splitPreservingTrailingNewline(diskText);
  if (!model) return lines;
  if (model.markers.some((marker) => marker.truncated)) return null;
  const base: string[] = [];
  let cursor = 0;
  for (const hunk of model.hunks) {
    const start = checkedHunkStart(lines, hunk);
    if (start === null || start < cursor) return null;
    while (cursor < start) base.push(lines[cursor++]);
    for (const line of hunk.lines) {
      if (line.type !== "add") base.push(line.text);
    }
    cursor += hunk.newCount;
  }
  return base.concat(lines.slice(cursor));
}

export function draftGutterMarkers(base: readonly string[], text: string): FileGutterDiffModel | null {
  const { lines } = splitPreservingTrailingNewline(text);
  const { matches, complete } = computeLineMatches(base, lines);
  // Never present a failed alignment as one large, revertible replacement.
  if (!complete) return null;
  const hunks: GitDiffHunk[] = [];
  let oldStart = 0;
  let newStart = 0;
  for (let i = 0; i <= lines.length; i++) {
    const oldIndex = i === lines.length ? base.length : matches[i];
    if (oldIndex === null) continue;
    const oldCount = oldIndex - oldStart;
    const newCount = i - newStart;
    if (oldCount || newCount) {
      const changes: GitDiffHunk["lines"] = [];
      for (let j = oldStart; j < oldIndex; j++) {
        changes.push({ type: "del", oldLine: j + 1, newLine: null, text: base[j] });
      }
      for (let j = newStart; j < i; j++) {
        changes.push({ type: "add", oldLine: null, newLine: j + 1, text: lines[j] });
      }
      hunks.push({
        header: "", sectionHeading: "", lines: changes,
        oldStart: oldStart + Number(oldCount > 0), oldCount,
        newStart: newStart + Number(newCount > 0), newCount,
      });
    }
    oldStart = oldIndex + 1;
    newStart = i + 1;
  }
  return hunks.length ? computeFileGutterMarkers(hunks) : null;
}
