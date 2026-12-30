import type {
  GitCommitDetail,
  GitCommitItem,
  GitCommitRef,
  GitResetMode,
} from "../bridge/types";

type ResetImpact = NonNullable<GitCommitDetail["resetImpact"]>;

export const EMPTY_TREE_SHA1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
export const EMPTY_TREE_SHA256 =
  "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321";

export type CommitFilterScope = "all" | "unpushed";

export interface CommitFilterOptions {
  onlyUnpushed?: boolean;
  onlyMine?: boolean;
}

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

export type SmartCommitActionKind = "reset-mixed" | "reset-hard" | "revert";

export interface SmartCommitAction {
  kind: SmartCommitActionKind;
  recommended: boolean;
  requiresConfirm: boolean;
  danger: boolean;
  forcePush: boolean;
}

export interface SmartCommitActionPlan {
  actions: SmartCommitAction[];
  includesPushed: boolean;
  revertBlockedReason: "root" | "merge" | null;
}

/**
 * Resolve the base OID for diffing a commit via `reviewTreeFileDiff`:
 * - Normal / merge commits diff against their first parent.
 * - Root commits diff against Git's canonical empty tree matching hash length.
 */
export function resolveCommitDiffBase(
  commit: Pick<GitCommitItem, "hash" | "parents">,
): string {
  if (commit.parents.length > 0 && commit.parents[0]) {
    return commit.parents[0];
  }
  return commit.hash.trim().length === 64 ? EMPTY_TREE_SHA256 : EMPTY_TREE_SHA1;
}

/**
 * Derive smart rollback/revert menu actions for a selected commit:
 * - Unpushed range: keep-edits reset (`--mixed`) is recommended; hard reset and optional revert are secondary.
 * - Includes pushed commit(s): non-rewriting revert is recommended (when supported); force-push resets are secondary and require confirmation.
 */
export function resolveSmartCommitActions(
  commit: Pick<GitCommitItem, "parents" | "pushed">,
  resetPlan: ResetPlan,
  resetImpact: ResetImpact | undefined,
): SmartCommitActionPlan {
  const revert = canRevertCommit(commit);
  const revertBlockedReason = revert.ok ? null : revert.reason;
  const pushedCount = resetImpact?.pushedCount ?? 0;
  const includesPushed = commit.pushed || pushedCount > 0;
  const canExecuteReset = resetPlan.canReset && resetImpact !== undefined;

  if (!includesPushed) {
    const actions: SmartCommitAction[] = [];
    if (canExecuteReset) {
      actions.push({
        kind: "reset-mixed",
        recommended: true,
        requiresConfirm: false,
        danger: false,
        forcePush: false,
      });
      actions.push({
        kind: "reset-hard",
        recommended: false,
        requiresConfirm: true,
        danger: true,
        forcePush: false,
      });
    }
    if (revert.ok) {
      actions.push({
        kind: "revert",
        recommended: !canExecuteReset,
        requiresConfirm: false,
        danger: false,
        forcePush: false,
      });
    }
    return { actions, includesPushed: false, revertBlockedReason };
  }

  const actions: SmartCommitAction[] = [];
  if (revert.ok) {
    actions.push({
      kind: "revert",
      recommended: true,
      requiresConfirm: false,
      danger: false,
      forcePush: false,
    });
  }
  if (canExecuteReset) {
    const forcePush = pushedCount > 0;
    actions.push({
      kind: "reset-mixed",
      recommended: false,
      requiresConfirm: requiresConfirmation("mixed", pushedCount),
      danger: false,
      forcePush,
    });
    actions.push({
      kind: "reset-hard",
      recommended: false,
      requiresConfirm: true,
      danger: true,
      forcePush,
    });
  }
  return { actions, includesPushed: true, revertBlockedReason };
}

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
  scopeOrOptions: CommitFilterScope | CommitFilterOptions = "all",
): GitCommitItem[] {
  const onlyUnpushed = typeof scopeOrOptions === "string"
    ? scopeOrOptions === "unpushed"
    : Boolean(scopeOrOptions.onlyUnpushed);
  const onlyMine = typeof scopeOrOptions === "string"
    ? false
    : Boolean(scopeOrOptions.onlyMine);
  const scoped = commits.filter(
    (c) => (!onlyUnpushed || !c.pushed) && (!onlyMine || Boolean(c.isMine)),
  );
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

// Local tips belong in the branch picker. They don't identify a commit's origin.
export function resolveCommitDisplayRef(
  refs: readonly GitCommitRef[],
  target: string,
): GitCommitRef | undefined {
  return refs.find((ref) => ref.kind === "tag") ??
    refs.find((ref) => ref.kind === "remote" && target !== `refs/remotes/${ref.name}`);
}
