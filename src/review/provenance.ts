import type { GitDiffHunk, GitFileDiff } from "../bridge/types";
import { joinWorkspaceRelPath, normalizeReviewPath } from "./ledger";
import type { TurnFile, TurnRecord } from "./types";

export type AttributionConfidence = "exact" | "line_overlap" | "file";

export interface TurnAttribution {
  turnKey: string;
  sessionKey: string;
  turnIndex: number;
  userItemId: string;
  promptPreview: string;
  startedAtMs: number;
  confidence: AttributionConfidence;
  matchedLines: number;
}

export interface FileProvenance {
  workspaceRelPath: string;
  turns: TurnAttribution[];
  latestTurn: TurnAttribution | null;
}

export interface TurnChangedFilesSummary {
  turnKey: string;
  sessionKey: string;
  turnIndex: number;
  userItemId: string;
  promptPreview: string;
  files: TurnFile[];
}

const CONFIDENCE_RANK: Record<AttributionConfidence, number> = {
  exact: 3,
  line_overlap: 2,
  file: 1,
};

function matchesWorkspacePath(file: TurnFile, normTarget: string): boolean {
  if (normalizeReviewPath(file.workspaceRelPath) === normTarget) return true;
  if (file.oldPath) {
    const oldWs = joinWorkspaceRelPath(file.repoRelPath, file.oldPath);
    if (oldWs === normTarget) return true;
  }
  return false;
}

function collectTypedLines(hunk: GitDiffHunk, type: "add" | "del"): string[] {
  const out: string[] = [];
  for (const line of hunk.lines) {
    if (line.type !== type) continue;
    const trimmed = line.text.trim();
    if (trimmed.length > 0) out.push(trimmed);
  }
  return out;
}

function hunkRange(start: number, count: number): [number, number] {
  const s = Math.max(1, start);
  const e = Math.max(s, s + Math.max(1, count) - 1);
  return [s, e];
}

function overlapSpan(a: [number, number], b: [number, number]): number {
  const lo = Math.max(a[0], b[0]);
  const hi = Math.min(a[1], b[1]);
  return hi >= lo ? hi - lo + 1 : 0;
}

/**
 * Attribute a working-tree diff hunk to the TurnRecord(s) whose diff added or modified those lines.
 * Returns attributions sorted by relevance (confidence -> matchedLines -> recency).
 */
export function attributeHunkToTurns(
  workspaceRelPath: string,
  hunk: GitDiffHunk,
  turns: readonly TurnRecord[],
): TurnAttribution[] {
  const normTarget = normalizeReviewPath(workspaceRelPath);
  if (!normTarget || turns.length === 0) return [];

  const targetAdded = collectTypedLines(hunk, "add");
  const targetDeleted = collectTypedLines(hunk, "del");
  const targetNewRange = hunkRange(hunk.newStart, hunk.newCount);
  const targetOldRange = hunkRange(hunk.oldStart, hunk.oldCount);

  const sortedTurns = [...turns].sort((a, b) => a.turnIndex - b.turnIndex);

  // Track which exact added lines were subsequently removed by a later turn, so stale turns
  // don't falsely claim lines that were deleted and replaced later.
  const turnEntries: {
    turn: TurnRecord;
    file: TurnFile;
    addedSet: Set<string>;
    deletedSet: Set<string>;
  }[] = [];

  for (const turn of sortedTurns) {
    const file = turn.files.find((f) => matchesWorkspacePath(f, normTarget));
    if (!file) continue;
    const addedSet = new Set<string>();
    const deletedSet = new Set<string>();
    if (file.diff) {
      for (const turnHunk of file.diff.hunks) {
        for (const line of collectTypedLines(turnHunk, "add")) addedSet.add(line);
        for (const line of collectTypedLines(turnHunk, "del")) deletedSet.add(line);
      }
    }
    turnEntries.push({ turn, file, addedSet, deletedSet });
  }

  if (turnEntries.length === 0) return [];

  const attributions: TurnAttribution[] = [];

  for (let i = 0; i < turnEntries.length; i += 1) {
    const { turn, file, addedSet, deletedSet } = turnEntries[i];

    if (!file.diff || file.diff.hunks.length === 0) {
      attributions.push({
        turnKey: turn.key,
        sessionKey: turn.sessionKey,
        turnIndex: turn.turnIndex,
        userItemId: turn.userItemId,
        promptPreview: turn.promptPreview,
        startedAtMs: turn.startedAtMs,
        confidence: "file",
        matchedLines: 0,
      });
      continue;
    }

    // Collect lines deleted (and not re-added) by later turns
    const removedLater = new Set<string>();
    for (let j = i + 1; j < turnEntries.length; j += 1) {
      for (const delLine of turnEntries[j].deletedSet) {
        if (!turnEntries[j].addedSet.has(delLine)) {
          removedLater.add(delLine);
        }
      }
    }

    let exactMatches = 0;
    if (targetAdded.length > 0) {
      for (const line of targetAdded) {
        if (addedSet.has(line) && !removedLater.has(line)) {
          exactMatches += 1;
        }
      }
    } else if (targetDeleted.length > 0) {
      // Pure deletion hunk: match against deleted lines in the turn
      for (const line of targetDeleted) {
        if (deletedSet.has(line)) {
          exactMatches += 1;
        }
      }
    }

    if (exactMatches > 0) {
      attributions.push({
        turnKey: turn.key,
        sessionKey: turn.sessionKey,
        turnIndex: turn.turnIndex,
        userItemId: turn.userItemId,
        promptPreview: turn.promptPreview,
        startedAtMs: turn.startedAtMs,
        confidence: "exact",
        matchedLines: exactMatches,
      });
      continue;
    }

    // Fallback: check line-range overlap
    let overlapCount = 0;
    for (const turnHunk of file.diff.hunks) {
      const turnNew = hunkRange(turnHunk.newStart, turnHunk.newCount);
      const turnOld = hunkRange(turnHunk.oldStart, turnHunk.oldCount);
      overlapCount += Math.max(
        overlapSpan(targetNewRange, turnNew),
        overlapSpan(targetOldRange, turnOld),
      );
    }

    if (overlapCount > 0) {
      attributions.push({
        turnKey: turn.key,
        sessionKey: turn.sessionKey,
        turnIndex: turn.turnIndex,
        userItemId: turn.userItemId,
        promptPreview: turn.promptPreview,
        startedAtMs: turn.startedAtMs,
        confidence: "line_overlap",
        matchedLines: overlapCount,
      });
    }
  }

  attributions.sort((a, b) => {
    const confDiff = CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence];
    if (confDiff !== 0) return confDiff;
    if (b.matchedLines !== a.matchedLines) return b.matchedLines - a.matchedLines;
    return b.turnIndex - a.turnIndex;
  });

  return attributions;
}

/**
 * Attribute a file (optionally with its current GitFileDiff) to the turns that modified it.
 */
export function attributeFileToTurns(
  workspaceRelPath: string,
  turns: readonly TurnRecord[],
  diff?: GitFileDiff | null,
): FileProvenance {
  const normTarget = normalizeReviewPath(workspaceRelPath);
  if (!normTarget || turns.length === 0) {
    return { workspaceRelPath: normTarget, turns: [], latestTurn: null };
  }

  const byKey = new Map<string, TurnAttribution>();

  if (diff && diff.hunks.length > 0) {
    for (const hunk of diff.hunks) {
      const hunkAttribs = attributeHunkToTurns(normTarget, hunk, turns);
      for (const attrib of hunkAttribs) {
        const existing = byKey.get(attrib.turnKey);
        if (!existing) {
          byKey.set(attrib.turnKey, { ...attrib });
        } else {
          const betterConf =
            CONFIDENCE_RANK[attrib.confidence] > CONFIDENCE_RANK[existing.confidence]
              ? attrib.confidence
              : existing.confidence;
          byKey.set(attrib.turnKey, {
            ...existing,
            confidence: betterConf,
            matchedLines: existing.matchedLines + attrib.matchedLines,
          });
        }
      }
    }
  }

  // Always include turns whose TurnFile list directly references the file if not already matched
  for (const turn of turns) {
    if (byKey.has(turn.key)) continue;
    const file = turn.files.find((f) => matchesWorkspacePath(f, normTarget));
    if (!file) continue;
    byKey.set(turn.key, {
      turnKey: turn.key,
      sessionKey: turn.sessionKey,
      turnIndex: turn.turnIndex,
      userItemId: turn.userItemId,
      promptPreview: turn.promptPreview,
      startedAtMs: turn.startedAtMs,
      confidence: "file",
      matchedLines: (file.additions ?? 0) + (file.deletions ?? 0),
    });
  }

  const list = [...byKey.values()].sort((a, b) => a.turnIndex - b.turnIndex);
  const latestTurn = list.length > 0 ? list[list.length - 1] : null;
  return { workspaceRelPath: normTarget, turns: list, latestTurn };
}

/** Reverse lookup: given a turnKey, return the files/hunks changed in that turn. */
export function lookupTurnChanges(
  turnKey: string,
  turns: readonly TurnRecord[],
): TurnChangedFilesSummary | null {
  const turn = turns.find((t) => t.key === turnKey);
  if (!turn) return null;
  return {
    turnKey: turn.key,
    sessionKey: turn.sessionKey,
    turnIndex: turn.turnIndex,
    userItemId: turn.userItemId,
    promptPreview: turn.promptPreview,
    files: turn.files,
  };
}

/** Reverse lookup: all turns in a session that modified `workspaceRelPath`. */
export function lookupTurnsTouchingFile(
  workspaceRelPath: string,
  turns: readonly TurnRecord[],
): TurnRecord[] {
  const normTarget = normalizeReviewPath(workspaceRelPath);
  if (!normTarget) return [];
  return turns
    .filter((turn) => turn.files.some((f) => matchesWorkspacePath(f, normTarget)))
    .sort((a, b) => a.turnIndex - b.turnIndex);
}
