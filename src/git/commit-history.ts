import type { GitCommitItem, GitResetMode } from "../bridge/types";

export interface ResetPlan {
  canReset: boolean;
  reason: "missing" | "root" | null;
  isHeadSelection: boolean;
  targetHash: string | null;
  targetShortHash: string | null;
  affectedCommits: GitCommitItem[];
  pushedAffectedCount: number;
}

export type RevertCheck =
  | { ok: true }
  | { ok: false; reason: "root" | "merge" };

/**
 * Resolve what resetting from the current HEAD means for a selected commit.
 * - Selecting HEAD undoes the latest commit by resetting to its first parent.
 * - Selecting an ancestor resets directly to that commit, undoing every newer commit above it.
 */
export function resolveResetPlan(
  commits: readonly GitCommitItem[],
  selectedHash: string | null,
): ResetPlan {
  if (!selectedHash) {
    return {
      canReset: false,
      reason: "missing",
      isHeadSelection: false,
      targetHash: null,
      targetShortHash: null,
      affectedCommits: [],
      pushedAffectedCount: 0,
    };
  }
  const index = commits.findIndex((c) => c.hash === selectedHash);
  if (index < 0) {
    return {
      canReset: false,
      reason: "missing",
      isHeadSelection: false,
      targetHash: null,
      targetShortHash: null,
      affectedCommits: [],
      pushedAffectedCount: 0,
    };
  }

  const selected = commits[index];
  if (index === 0) {
    const pushedAffectedCount = selected.pushed ? 1 : 0;
    if (selected.parents.length === 0) {
      return {
        canReset: false,
        reason: "root",
        isHeadSelection: true,
        targetHash: null,
        targetShortHash: null,
        affectedCommits: [selected],
        pushedAffectedCount,
      };
    }
    const parentHash = selected.parents[0];
    const parent = commits.find((c) => c.hash === parentHash);
    return {
      canReset: true,
      reason: null,
      isHeadSelection: true,
      targetHash: parentHash,
      targetShortHash: parent?.shortHash ?? parentHash.slice(0, 7),
      affectedCommits: [selected],
      pushedAffectedCount,
    };
  }

  const affectedCommits = commits.slice(0, index);
  const pushedAffectedCount = affectedCommits.filter((c) => c.pushed).length;
  return {
    canReset: true,
    reason: null,
    isHeadSelection: false,
    targetHash: selected.hash,
    targetShortHash: selected.shortHash,
    affectedCommits,
    pushedAffectedCount,
  };
}

export function requiresConfirmation(mode: GitResetMode, pushedAffectedCount: number): boolean {
  return mode === "hard" || pushedAffectedCount > 0;
}

export function canRevertCommit(commit: Pick<GitCommitItem, "parents">): RevertCheck {
  if (commit.parents.length === 0) return { ok: false, reason: "root" };
  if (commit.parents.length > 1) return { ok: false, reason: "merge" };
  return { ok: true };
}

export function filterCommits(commits: readonly GitCommitItem[], query: string): GitCommitItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...commits];
  return commits.filter(
    (commit) =>
      commit.subject.toLowerCase().includes(q) ||
      commit.shortHash.toLowerCase().includes(q) ||
      commit.hash.toLowerCase().includes(q) ||
      commit.authorName.toLowerCase().includes(q) ||
      commit.refs.some((ref) => ref.name.toLowerCase().includes(q)),
  );
}
