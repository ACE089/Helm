import type { GitCommitItem, GitCommitRef, GitResetMode } from "../bridge/types";

export type CommitFilterScope = "all" | "unpushed";

export interface ResetPlan {
  canReset: boolean;
  reason: "missing" | "root" | null;
  isHeadSelection: boolean;
  targetHash: string | null;
  targetShortHash: string | null;
}

export type RevertCheck =
  | { ok: true }
  | { ok: false; reason: "root" | "merge" };

/** Resolve the target; the commit graph determines the impact separately. */
export function resolveResetPlan(
  commits: readonly GitCommitItem[],
  selectedHash: string | null,
): ResetPlan {
  const selected = commits.find((commit) => commit.hash === selectedHash);
  const isHeadSelection = selected !== undefined && selected === commits[0];
  const targetHash = (isHeadSelection ? selected?.parents[0] : selected?.hash) ?? null;
  return {
    canReset: targetHash !== null,
    reason: !selected ? "missing" : targetHash === null ? "root" : null,
    isHeadSelection,
    targetHash,
    targetShortHash: targetHash
      ? commits.find((commit) => commit.hash === targetHash)?.shortHash ?? targetHash.slice(0, 7)
      : null,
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

export function filterCommits(
  commits: readonly GitCommitItem[],
  query: string,
  scope: CommitFilterScope = "all",
): GitCommitItem[] {
  const scoped = scope === "unpushed" ? commits.filter((c) => !c.pushed) : [...commits];
  const q = query.trim().toLowerCase();
  if (!q) return scoped;
  return scoped.filter(
    (commit) =>
      commit.subject.toLowerCase().includes(q) ||
      commit.shortHash.toLowerCase().includes(q) ||
      commit.hash.toLowerCase().includes(q) ||
      commit.authorName.toLowerCase().includes(q) ||
      commit.refs.some((ref) => ref.name.toLowerCase().includes(q)),
  );
}

/**
 * Filter commit refs to omit the current checked-out local branch when it is already
 * displayed in the dialog header, keeping tags, remotes, and other local branches visible.
 */
export function filterDistinctRefs(
  refs: readonly GitCommitRef[],
  currentBranch: string,
  detached: boolean,
): GitCommitRef[] {
  if (detached || !currentBranch) return [...refs];
  return refs.filter((ref) => !(ref.kind === "local" && ref.name === currentBranch));
}
