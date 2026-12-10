import type { GitDiffHunk, GitFileDiff, HunkPatchSpec } from "../bridge/types";
import { fnv1aHex, normalizeReviewPath } from "./ledger";
import type { HunkRevertRecord, TurnFile, TurnRecord } from "./types";

export interface HunkOverlapTurn {
  turnKey: string;
  turnIndex: number;
  promptPreview: string;
  overlappingLines: number;
  fileLevelOnly: boolean;
}

export interface HunkOverlapInfo {
  hasOverlap: boolean;
  overlappingTurns: HunkOverlapTurn[];
  warningText: string | null;
}

/**
 * Stable content fingerprint for a diff hunk.
 * Changes whenever any added/removed/context line in the hunk changes, so read state
 * automatically invalidates when the AI edits the hunk again.
 */
export function hunkFingerprint(hunk: GitDiffHunk, occurrenceIndex = 0): string {
  const canonical = hunk.lines
    .map((line) => {
      const prefix = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
      return `${prefix}${line.text}`;
    })
    .join("\n");
  const base = fnv1aHex(canonical);
  return occurrenceIndex > 0 ? `${base}#${occurrenceIndex}` : base;
}

/**
 * Compute unique fingerprints for every hunk in a diff (disambiguating identical hunks
 * within the same file via occurrence counters).
 */
export function computeHunkFingerprints(hunks: readonly GitDiffHunk[]): string[] {
  const seen = new Map<string, number>();
  return hunks.map((hunk) => {
    const base = hunkFingerprint(hunk, 0);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count > 0 ? `${base}#${count}` : base;
  });
}

export function computeDiffFingerprint(diff: GitFileDiff): string {
  const fps = computeHunkFingerprints(diff.hunks);
  return fnv1aHex(`${fps.join("|")}|${diff.additions}|${diff.deletions}`);
}

export function makeHunkLabel(hunk: GitDiffHunk): string {
  const heading = hunk.sectionHeading?.trim();
  const base = hunk.header?.trim() || `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`;
  return heading ? `${base} ${heading}` : base;
}

/**
 * Construct a HunkPatchSpec that reverts `hunk` (from "new" back to "old") in the working file.
 * Returns null when the hunk has no searchable lines on the current side (e.g. a pure deletion
 * hunk with zero context lines) or is a no-op.
 */
export function buildRevertHunkPatch(hunk: GitDiffHunk): HunkPatchSpec | null {
  const find: string[] = [];
  const replace: string[] = [];

  for (const line of hunk.lines) {
    if (line.type === "context") {
      find.push(line.text);
      replace.push(line.text);
    } else if (line.type === "add") {
      find.push(line.text);
    } else if (line.type === "del") {
      replace.push(line.text);
    }
  }

  if (find.length === 0) return null;
  if (find.length === replace.length && find.every((text, i) => text === replace[i])) {
    return null;
  }

  let hintLine: number | null = null;
  for (const line of hunk.lines) {
    if (line.newLine !== null && line.newLine > 0) {
      hintLine = line.newLine;
      break;
    }
  }
  if (hintLine === null) {
    hintLine = hunk.newStart > 0 ? hunk.newStart : 1;
  }

  return { find, replace, hintLine };
}

/**
 * Construct the reverse HunkPatchSpec that undoes a previously applied HunkRevertRecord.
 * Returns null if the applied replacement was empty (0 lines left to search for).
 */
export function buildUndoHunkPatch(record: HunkRevertRecord): HunkPatchSpec | null {
  if (record.patch.replace.length === 0) return null;
  return {
    find: [...record.patch.replace],
    replace: [...record.patch.find],
    hintLine: record.appliedAtLine ?? record.patch.hintLine ?? 1,
  };
}

function hunkLineRange(start: number, count: number): [number, number] {
  const safeStart = Math.max(1, start);
  const safeEnd = Math.max(safeStart, safeStart + Math.max(1, count) - 1);
  return [safeStart, safeEnd];
}

function rangesOverlap(a: [number, number], b: [number, number], padding = 2): boolean {
  return a[0] - padding <= b[1] && b[0] <= a[1] + padding;
}

function countRangeOverlap(a: [number, number], b: [number, number]): number {
  const lo = Math.max(a[0], b[0]);
  const hi = Math.min(a[1], b[1]);
  return hi >= lo ? hi - lo + 1 : 0;
}

function nonEmptyChangedLines(hunk: GitDiffHunk): Set<string> {
  const out = new Set<string>();
  for (const line of hunk.lines) {
    if (line.type === "context") continue;
    const trimmed = line.text.trim();
    if (trimmed.length > 0) out.add(trimmed);
  }
  return out;
}

function findMatchingTurnFile(turn: TurnRecord, normWorkspacePath: string): TurnFile | null {
  for (const file of turn.files) {
    if (normalizeReviewPath(file.workspaceRelPath) === normWorkspacePath) return file;
    if (file.oldPath) {
      const repoNorm = normalizeReviewPath(file.repoRelPath);
      const oldWs = !repoNorm || repoNorm === "."
        ? normalizeReviewPath(file.oldPath)
        : `${repoNorm}/${normalizeReviewPath(file.oldPath)}`;
      if (oldWs === normWorkspacePath) return file;
    }
  }
  return null;
}

function measureTurnOverlap(
  targetRange: [number, number],
  targetLines: Set<string>,
  turnFile: TurnFile,
): { overlappingLines: number; matched: boolean; fileLevelOnly: boolean } {
  if (!turnFile.diff || turnFile.diff.hunks.length === 0) {
    return { overlappingLines: 0, matched: true, fileLevelOnly: true };
  }

  let overlappingLines = 0;
  let matched = false;
  for (const otherHunk of turnFile.diff.hunks) {
    const oldRange = hunkLineRange(otherHunk.oldStart, otherHunk.oldCount);
    const newRange = hunkLineRange(otherHunk.newStart, otherHunk.newCount);
    if (rangesOverlap(targetRange, oldRange) || rangesOverlap(targetRange, newRange)) {
      matched = true;
      overlappingLines += Math.max(
        1,
        countRangeOverlap(targetRange, oldRange),
        countRangeOverlap(targetRange, newRange),
      );
    }
    const otherLines = nonEmptyChangedLines(otherHunk);
    let sharedLines = 0;
    for (const line of targetLines) {
      if (otherLines.has(line)) sharedLines += 1;
    }
    if (sharedLines > 0) {
      matched = true;
      overlappingLines = Math.max(overlappingLines, sharedLines);
    }
  }

  return { overlappingLines, matched, fileLevelOnly: false };
}

/**
 * Detect whether later turns modified overlapping lines in the same file, so the UI can warn
 * before reverting a hunk.
 */
export function detectHunkOverlapWithLaterTurns(opts: {
  workspaceRelPath: string;
  hunk: GitDiffHunk;
  sourceTurnIndex?: number | null;
  turns: readonly TurnRecord[];
}): HunkOverlapInfo {
  const normPath = normalizeReviewPath(opts.workspaceRelPath);
  if (!normPath || opts.turns.length === 0) {
    return { hasOverlap: false, overlappingTurns: [], warningText: null };
  }

  const targetRange = hunkLineRange(opts.hunk.newStart, opts.hunk.newCount);
  const targetLines = nonEmptyChangedLines(opts.hunk);
  const sortedTurns = [...opts.turns].sort((a, b) => a.turnIndex - b.turnIndex);

  if (opts.sourceTurnIndex !== undefined && opts.sourceTurnIndex !== null) {
    const overlappingTurns: HunkOverlapTurn[] = [];
    for (const turn of sortedTurns) {
      if (turn.turnIndex <= opts.sourceTurnIndex) continue;
      const turnFile = findMatchingTurnFile(turn, normPath);
      if (!turnFile) continue;
      const measured = measureTurnOverlap(targetRange, targetLines, turnFile);
      if (measured.matched) {
        overlappingTurns.push({
          turnKey: turn.key,
          turnIndex: turn.turnIndex,
          promptPreview: turn.promptPreview,
          overlappingLines: measured.overlappingLines,
          fileLevelOnly: measured.fileLevelOnly,
        });
      }
    }
    if (overlappingTurns.length === 0) {
      return { hasOverlap: false, overlappingTurns: [], warningText: null };
    }
    const labels = overlappingTurns.map((t) => `第 ${t.turnIndex + 1} 轮`).join("、");
    return {
      hasOverlap: true,
      overlappingTurns,
      warningText: `后续${labels}也修改了附近代码，回滚可能冲突或影响后续改动`,
    };
  }

  // Live working-tree mode (no explicit source turn): check if multiple turns touched this hunk
  const touching: HunkOverlapTurn[] = [];
  for (const turn of sortedTurns) {
    const turnFile = findMatchingTurnFile(turn, normPath);
    if (!turnFile) continue;
    const measured = measureTurnOverlap(targetRange, targetLines, turnFile);
    if (measured.matched && !measured.fileLevelOnly) {
      touching.push({
        turnKey: turn.key,
        turnIndex: turn.turnIndex,
        promptPreview: turn.promptPreview,
        overlappingLines: measured.overlappingLines,
        fileLevelOnly: false,
      });
    }
  }

  if (touching.length <= 1) {
    return { hasOverlap: false, overlappingTurns: [], warningText: null };
  }

  const labels = touching.map((t) => `第 ${t.turnIndex + 1} 轮`).join("、");
  return {
    hasOverlap: true,
    overlappingTurns: touching,
    warningText: `${labels}均修改了此区域，回滚将一并撤销相关改动`,
  };
}
