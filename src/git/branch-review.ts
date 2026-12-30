import type { GitBranchInfo, GitCommitLogPage, GitCommitFileStat, RepoFileChange, RepoSummary } from "../bridge/types";
import { COMMON_BASE_BRANCH_NAMES, orderedBaseRefs, remoteShortName } from "./branch-actions";

const TRUNK_BRANCH_NAMES = new Set(["main", "master", "dev", "develop"]);

function branchShortName(ref: string): string {
  if (ref.startsWith("refs/heads/")) return ref.slice("refs/heads/".length);
  if (ref.startsWith("refs/remotes/")) return remoteShortName(ref);
  return ref;
}

/**
 * Integration/trunk refs to exclude when showing only commits introduced by a feature branch.
 * Returns an empty list when already viewing a trunk/default branch or detached HEAD.
 */
export function branchHistoryExcludes(info: GitBranchInfo, target: string): string[] {
  if (!target || target === "HEAD") return [];
  const defaultRefs = [info.defaultBase, ...info.defaultBranches].filter((ref): ref is string => Boolean(ref));
  const trunkNames = new Set<string>(TRUNK_BRANCH_NAMES);
  for (const ref of defaultRefs) {
    trunkNames.add(branchShortName(ref));
  }
  const targetShort = branchShortName(target);
  if (defaultRefs.includes(target) || trunkNames.has(targetShort)) {
    return [];
  }
  const candidates = new Set<string>([
    ...info.localBranches,
    ...info.remoteBranches,
    ...defaultRefs,
  ]);
  const excludes: string[] = [];
  for (const ref of candidates) {
    if (ref === target) continue;
    const short = branchShortName(ref);
    if (short === targetShort) continue;
    if (defaultRefs.includes(ref) || trunkNames.has(short)) {
      excludes.push(ref);
    }
  }
  return excludes.sort();
}

export function checkoutRef(repo: Pick<RepoSummary, "branch" | "detached">): string {
  return repo.detached ? "HEAD" : `refs/heads/${repo.branch}`;
}

// A sibling ref can point at HEAD. Matching the object ID alone can't authorize rollback.
export function reviewingCheckout(
  repo: Pick<RepoSummary, "branch" | "detached">,
  ref: string,
  log: GitCommitLogPage,
): boolean {
  return Boolean(log.head && log.head === log.tip && ref === checkoutRef(repo) && ref === checkoutRef(log));
}

export function reviewBases(info: GitBranchInfo, target: string): string[] {
  return orderedBaseRefs([info]).filter(ref => ref !== target);
}

export function defaultReviewBase(info: GitBranchInfo, target: string): string | null {
  const options = reviewBases(info, target);
  const defaults = [info.defaultBase, ...info.defaultBranches];
  // A feature branch's tracking ref often points at the same commit after a push.
  // Prefer the remote default, then a conventional integration branch.
  return defaults.find(ref => ref && options.includes(ref)) ??
    COMMON_BASE_BRANCH_NAMES.flatMap(name => [
      options.find(ref => ref.startsWith("refs/remotes/") && ref.endsWith(`/${name}`)),
      options.find(ref => ref === `refs/heads/${name}`),
    ]).find(Boolean) ??
    options.find(ref => ref === `refs/remotes/${info.upstream}`) ??
    options[0] ?? null;
}

export function reviewFile(repoRelPath: string, stat: GitCommitFileStat): RepoFileChange {
  return {
    ...stat, staged: false, worktreeHash: null,
    workspaceRelPath: !repoRelPath || repoRelPath === "." ? stat.path : `${repoRelPath}/${stat.path}`,
  };
}

export function appendHistoryPage(log: GitCommitLogPage, next: GitCommitLogPage): GitCommitLogPage | null {
  if (log.tip !== next.tip || log.head !== next.head || log.branch !== next.branch ||
      log.detached !== next.detached || log.upstream !== next.upstream ||
      log.unpushedCommits !== next.unpushedCommits) return null;
  const loaded = new Set(log.commits.map(c => c.hash));
  return { ...next, commits: [...log.commits, ...next.commits.filter(c => !loaded.has(c.hash))] };
}
