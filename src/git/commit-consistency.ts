import type { RepoFileChange, RepoSummary } from "../bridge/types";

export interface CommitFileFingerprint {
  path: string;
  oldPath: string | null;
  status: string;
  hasStaged: boolean;
  hasUnstaged: boolean;
  worktreeHash: string | null;
  additions: number | null;
  deletions: number | null;
}

export interface CommitGenBaseline {
  cwd: string;
  repoRelPath: string;
  branch: string;
  detached: boolean;
  files: CommitFileFingerprint[];
}

export interface CommitStalenessResult {
  stale: boolean;
  reason: "selection_changed" | "content_changed" | null;
  changedPaths: string[];
}

export interface PreCommitReviewedFile extends CommitFileFingerprint {
  stagedStatus: string | null;
  unstagedStatus: string | null;
}

export interface PreCommitReviewedSnapshot {
  cwd: string;
  repoRelPath: string;
  branch: string;
  detached: boolean;
  files: PreCommitReviewedFile[];
}

export interface PreCommitDriftItem {
  path: string;
  kind: "modified" | "disappeared";
}

export interface PreCommitDriftResult {
  hasDrift: boolean;
  branchChanged: boolean;
  previousBranch: string;
  freshBranch: string | null;
  freshDetached: boolean | null;
  repoMissing: boolean;
  modifiedPaths: string[];
  disappearedPaths: string[];
  changedPaths: string[];
  items: PreCommitDriftItem[];
}

export interface MixedStagedCandidate {
  hasStaged?: boolean;
  hasUnstaged?: boolean;
  stagedFile?: RepoFileChange | null;
  unstagedFile?: RepoFileChange | null;
}

export interface UnifiedLikeFile {
  path: string;
  file: RepoFileChange;
  hasStaged: boolean;
  stagedFile?: RepoFileChange | null;
  unstagedFile?: RepoFileChange | null;
  additions: number | null;
  deletions: number | null;
}

function sumNullable(a: number | null, b: number | null): number | null {
  if (a === null && b === null) return null;
  return (a ?? 0) + (b ?? 0);
}

export function normalizeCommitFileFingerprint(file: {
  path: string;
  oldPath?: string | null;
  status: string;
  hasStaged: boolean;
  hasUnstaged: boolean;
  worktreeHash?: string | null;
  additions?: number | null;
  deletions?: number | null;
}): CommitFileFingerprint {
  return {
    path: file.path,
    oldPath: file.oldPath ?? null,
    status: file.status,
    hasStaged: file.hasStaged,
    hasUnstaged: file.hasUnstaged,
    worktreeHash: file.worktreeHash ?? null,
    additions: file.additions ?? null,
    deletions: file.deletions ?? null,
  };
}

export function buildCommitGenBaseline(
  repo: { relPath: string; branch: string; detached?: boolean },
  cwd: string,
  files: ReadonlyArray<{
    path: string;
    oldPath?: string | null;
    status: string;
    hasStaged: boolean;
    hasUnstaged: boolean;
    worktreeHash?: string | null;
    additions?: number | null;
    deletions?: number | null;
  }>,
): CommitGenBaseline {
  const normalized = files
    .map(normalizeCommitFileFingerprint)
    .sort((a, b) => a.path.localeCompare(b.path));
  return {
    cwd,
    repoRelPath: repo.relPath,
    branch: repo.branch,
    detached: Boolean(repo.detached),
    files: normalized,
  };
}

function fingerprintsEqual(a: CommitFileFingerprint, b: CommitFileFingerprint): boolean {
  return (
    a.path === b.path &&
    a.oldPath === b.oldPath &&
    a.status === b.status &&
    a.hasStaged === b.hasStaged &&
    a.hasUnstaged === b.hasUnstaged &&
    a.worktreeHash === b.worktreeHash &&
    a.additions === b.additions &&
    a.deletions === b.deletions
  );
}

/**
 * Checks whether the current checked file set (or any checked file's content/status)
 * diverged from the baseline captured when the AI commit message was generated.
 */
export function isCommitMessageStale(
  baseline: CommitGenBaseline | null | undefined,
  currentCheckedFiles: ReadonlyArray<{
    path: string;
    oldPath?: string | null;
    status: string;
    hasStaged: boolean;
    hasUnstaged: boolean;
    worktreeHash?: string | null;
    additions?: number | null;
    deletions?: number | null;
  }>,
): CommitStalenessResult {
  if (!baseline) {
    return { stale: false, reason: null, changedPaths: [] };
  }

  const baselineByPath = new Map(baseline.files.map((f) => [f.path, f]));
  const currentByPath = new Map(
    currentCheckedFiles.map((f) => [f.path, normalizeCommitFileFingerprint(f)]),
  );

  let selectionChanged = false;
  let contentChanged = false;
  const changed = new Set<string>();

  for (const [path, prev] of baselineByPath) {
    const next = currentByPath.get(path);
    if (!next) {
      selectionChanged = true;
      changed.add(path);
      continue;
    }
    if (!fingerprintsEqual(prev, next)) {
      contentChanged = true;
      changed.add(path);
    }
  }

  for (const path of currentByPath.keys()) {
    if (!baselineByPath.has(path)) {
      selectionChanged = true;
      changed.add(path);
    }
  }

  if (!selectionChanged && !contentChanged) {
    return { stale: false, reason: null, changedPaths: [] };
  }

  return {
    stale: true,
    reason: selectionChanged ? "selection_changed" : "content_changed",
    changedPaths: [...changed].sort((a, b) => a.localeCompare(b)),
  };
}

/**
 * Builds a normalized per-path map of a repository's staged + unstaged files, matching
 * `ReviewPane`'s `mergeRepoFiles` semantics while retaining per-side statuses.
 */
export function buildRepoFileMap(repo: RepoSummary): Map<string, PreCommitReviewedFile> {
  const byPath = new Map<string, PreCommitReviewedFile>();

  for (const staged of repo.staged) {
    byPath.set(staged.path, {
      path: staged.path,
      oldPath: staged.oldPath ?? null,
      status: staged.status,
      hasStaged: true,
      hasUnstaged: false,
      stagedStatus: staged.status,
      unstagedStatus: null,
      worktreeHash: staged.worktreeHash ?? null,
      additions: staged.additions ?? null,
      deletions: staged.deletions ?? null,
    });
  }

  for (const unstaged of repo.unstaged) {
    const existing = byPath.get(unstaged.path);
    if (existing) {
      byPath.set(unstaged.path, {
        path: unstaged.path,
        oldPath: unstaged.oldPath ?? existing.oldPath ?? null,
        status:
          existing.status === "added" && unstaged.status === "modified"
            ? "added"
            : unstaged.status,
        hasStaged: true,
        hasUnstaged: true,
        stagedStatus: existing.stagedStatus,
        unstagedStatus: unstaged.status,
        worktreeHash: unstaged.worktreeHash ?? existing.worktreeHash ?? null,
        additions: sumNullable(existing.additions, unstaged.additions ?? null),
        deletions: sumNullable(existing.deletions, unstaged.deletions ?? null),
      });
    } else {
      byPath.set(unstaged.path, {
        path: unstaged.path,
        oldPath: unstaged.oldPath ?? null,
        status: unstaged.status,
        hasStaged: false,
        hasUnstaged: true,
        stagedStatus: null,
        unstagedStatus: unstaged.status,
        worktreeHash: unstaged.worktreeHash ?? null,
        additions: unstaged.additions ?? null,
        deletions: unstaged.deletions ?? null,
      });
    }
  }

  return byPath;
}

export function buildPreCommitReviewedSnapshot(
  cwd: string,
  repo: RepoSummary,
  checkedFiles: readonly UnifiedLikeFile[],
): PreCommitReviewedSnapshot {
  const files: PreCommitReviewedFile[] = checkedFiles.map((item) => ({
    path: item.path,
    oldPath: item.stagedFile?.oldPath ?? item.unstagedFile?.oldPath ?? item.file.oldPath ?? null,
    status: item.file.status,
    hasStaged: Boolean(item.stagedFile ?? item.hasStaged),
    hasUnstaged: Boolean(item.unstagedFile),
    stagedStatus: item.stagedFile?.status ?? null,
    unstagedStatus: item.unstagedFile?.status ?? null,
    worktreeHash:
      item.unstagedFile?.worktreeHash ??
      item.stagedFile?.worktreeHash ??
      item.file.worktreeHash ??
      null,
    additions: item.additions ?? null,
    deletions: item.deletions ?? null,
  }));

  return {
    cwd,
    repoRelPath: repo.relPath,
    branch: repo.branch,
    detached: repo.detached,
    files: files.sort((a, b) => a.path.localeCompare(b.path)),
  };
}

/**
 * Compares the checked files the user reviewed against a freshly fetched `RepoSummary`
 * right before committing. Detects modified files, disappeared files, and branch changes.
 */
export function diffPreCommitSnapshot(
  reviewed: PreCommitReviewedSnapshot,
  freshRepo: RepoSummary | null | undefined,
): PreCommitDriftResult {
  if (!freshRepo) {
    const disappearedPaths = reviewed.files.map((f) => f.path);
    return {
      hasDrift: true,
      branchChanged: false,
      previousBranch: reviewed.branch,
      freshBranch: null,
      freshDetached: null,
      repoMissing: true,
      modifiedPaths: [],
      disappearedPaths,
      changedPaths: disappearedPaths,
      items: disappearedPaths.map((path) => ({ path, kind: "disappeared" })),
    };
  }

  const branchChanged =
    freshRepo.branch !== reviewed.branch || freshRepo.detached !== reviewed.detached;
  const freshMap = buildRepoFileMap(freshRepo);
  const modifiedPaths: string[] = [];
  const disappearedPaths: string[] = [];
  const items: PreCommitDriftItem[] = [];

  for (const prev of reviewed.files) {
    const next = freshMap.get(prev.path);
    if (!next) {
      disappearedPaths.push(prev.path);
      items.push({ path: prev.path, kind: "disappeared" });
      continue;
    }
    if (
      !fingerprintsEqual(prev, next) ||
      prev.stagedStatus !== next.stagedStatus ||
      prev.unstagedStatus !== next.unstagedStatus
    ) {
      modifiedPaths.push(prev.path);
      items.push({ path: prev.path, kind: "modified" });
    }
  }

  const changedPaths = [...modifiedPaths, ...disappearedPaths];
  return {
    hasDrift: branchChanged || changedPaths.length > 0,
    branchChanged,
    previousBranch: reviewed.branch,
    freshBranch: freshRepo.branch,
    freshDetached: freshRepo.detached,
    repoMissing: false,
    modifiedPaths,
    disappearedPaths,
    changedPaths,
    items,
  };
}

/** Filters selected paths down to those still dirty in the freshly fetched repo snapshot. */
export function filterFreshCommitPaths(
  paths: readonly string[],
  freshRepo: RepoSummary | null | undefined,
): string[] {
  if (!freshRepo) return [];
  const freshMap = buildRepoFileMap(freshRepo);
  return paths.filter((path) => freshMap.has(path));
}

/** Returns files that have BOTH staged and unstaged changes (`MM` / `AM` / `RM`). */
export function findMixedStagedFiles<T extends MixedStagedCandidate>(files: readonly T[]): T[] {
  return files.filter((item) => {
    const hasStaged = Boolean(item.stagedFile ?? item.hasStaged);
    const hasUnstaged = Boolean(item.unstagedFile ?? item.hasUnstaged);
    return hasStaged && hasUnstaged;
  });
}
