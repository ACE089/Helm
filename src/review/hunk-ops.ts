import type { GitDiffHunk, GitFileDiff } from "../bridge/types";
import { fnv1aHex } from "./ledger";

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
