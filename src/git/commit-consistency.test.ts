import { describe, expect, it } from "vitest";
import type { RepoFileChange, RepoSummary } from "../bridge/types";
import {
  buildCommitGenBaseline,
  buildPreCommitReviewedSnapshot,
  diffPreCommitSnapshot,
  filterFreshCommitPaths,
  findMixedStagedFiles,
  isCommitMessageStale,
  type UnifiedLikeFile,
} from "./commit-consistency";

function makeChange(overrides: Partial<RepoFileChange> = {}): RepoFileChange {
  return {
    path: "src/app.ts",
    oldPath: null,
    workspaceRelPath: "src/app.ts",
    status: "modified",
    staged: false,
    additions: 3,
    deletions: 1,
    worktreeHash: "h1",
    ...overrides,
  };
}

function makeRepo(overrides: Partial<RepoSummary> = {}): RepoSummary {
  return {
    relPath: ".",
    name: "repo",
    absPath: "/path/to/workspace",
    branch: "main",
    detached: false,
    upstream: "origin/main",
    ahead: 0,
    behind: 0,
    unpushedCommits: 0,
    hasHead: true,
    staged: [],
    unstaged: [makeChange()],
    totalChanged: 1,
    additions: 3,
    deletions: 1,
    error: null,
    ...overrides,
  };
}

function makeUnified(
  file: RepoFileChange,
  stagedFile: RepoFileChange | null = null,
  unstagedFile: RepoFileChange | null = file,
): UnifiedLikeFile {
  return {
    path: file.path,
    file,
    hasStaged: Boolean(stagedFile),
    stagedFile,
    unstagedFile,
    additions: (stagedFile?.additions ?? 0) + (unstagedFile?.additions ?? 0),
    deletions: (stagedFile?.deletions ?? 0) + (unstagedFile?.deletions ?? 0),
  };
}

describe("commit-consistency", () => {
  it("detects commit message staleness across selection and content changes in single-repo and multi-repo", () => {
    const repoA = makeRepo({ relPath: "services/api", name: "api" });
    const baseFiles = [
      {
        path: "src/a.ts",
        oldPath: null,
        status: "modified",
        hasStaged: false,
        hasUnstaged: true,
        worktreeHash: "hash-a1",
        additions: 2,
        deletions: 1,
      },
      {
        path: "src/b.ts",
        oldPath: null,
        status: "modified",
        hasStaged: true,
        hasUnstaged: false,
        worktreeHash: "hash-b1",
        additions: 4,
        deletions: 0,
      },
    ];
    const baseline = buildCommitGenBaseline(repoA, "/path/to/workspace", baseFiles);

    // Identical selection and hashes (different order) -> not stale.
    expect(isCommitMessageStale(baseline, [baseFiles[1], baseFiles[0]])).toEqual({
      stale: false,
      reason: null,
      changedPaths: [],
    });

    // No baseline -> never stale.
    expect(isCommitMessageStale(null, baseFiles)).toEqual({
      stale: false,
      reason: null,
      changedPaths: [],
    });

    // Content hash changed even with identical line counts -> content_changed.
    const edited = [
      { ...baseFiles[0], worktreeHash: "hash-a2" },
      baseFiles[1],
    ];
    expect(isCommitMessageStale(baseline, edited)).toEqual({
      stale: true,
      reason: "content_changed",
      changedPaths: ["src/a.ts"],
    });

    // File removed from checked selection -> selection_changed.
    expect(isCommitMessageStale(baseline, [baseFiles[0]])).toEqual({
      stale: true,
      reason: "selection_changed",
      changedPaths: ["src/b.ts"],
    });

    // File added to checked selection -> selection_changed.
    const added = [
      ...baseFiles,
      {
        path: "src/c.ts",
        oldPath: null,
        status: "untracked",
        hasStaged: false,
        hasUnstaged: true,
        worktreeHash: "hash-c1",
        additions: 1,
        deletions: 0,
      },
    ];
    expect(isCommitMessageStale(baseline, added)).toEqual({
      stale: true,
      reason: "selection_changed",
      changedPaths: ["src/c.ts"],
    });

    // Staging state changed on the same file -> content_changed.
    const restaged = [
      { ...baseFiles[0], hasStaged: true },
      baseFiles[1],
    ];
    expect(isCommitMessageStale(baseline, restaged)).toEqual({
      stale: true,
      reason: "content_changed",
      changedPaths: ["src/a.ts"],
    });
  });

  it("diffPreCommitSnapshot passes cleanly when unchanged and ignores unrelated dirty files", () => {
    const picked = makeChange({ path: "src/pick.ts", workspaceRelPath: "services/app/src/pick.ts", worktreeHash: "p1" });
    const other = makeChange({ path: "src/other.ts", workspaceRelPath: "services/app/src/other.ts", worktreeHash: "o1" });
    const repo = makeRepo({ relPath: "services/app", name: "app", unstaged: [picked, other] });
    const reviewed = buildPreCommitReviewedSnapshot("/path/to/workspace", repo, [makeUnified(picked)]);

    const freshRepo = makeRepo({
      relPath: "services/app",
      name: "app",
      unstaged: [
        picked,
        makeChange({ path: "src/other.ts", workspaceRelPath: "services/app/src/other.ts", worktreeHash: "o2", additions: 9 }),
      ],
    });
    const drift = diffPreCommitSnapshot(reviewed, freshRepo);
    expect(drift.hasDrift).toBe(false);
    expect(drift.changedPaths).toEqual([]);
  });

  it("diffPreCommitSnapshot detects modified hash, vanished file, branch switch, and missing repo", () => {
    const f1 = makeChange({ path: "src/one.ts", worktreeHash: "h1" });
    const f2 = makeChange({ path: "src/two.ts", worktreeHash: "h2" });
    const repo = makeRepo({ relPath: ".", branch: "main", unstaged: [f1, f2] });
    const reviewed = buildPreCommitReviewedSnapshot("/path/to/workspace", repo, [
      makeUnified(f1),
      makeUnified(f2),
    ]);

    const fresh = makeRepo({
      relPath: ".",
      branch: "feature/x",
      unstaged: [makeChange({ path: "src/one.ts", worktreeHash: "h1-updated" })],
    });
    const drift = diffPreCommitSnapshot(reviewed, fresh);
    expect(drift.hasDrift).toBe(true);
    expect(drift.branchChanged).toBe(true);
    expect(drift.previousBranch).toBe("main");
    expect(drift.freshBranch).toBe("feature/x");
    expect(drift.modifiedPaths).toEqual(["src/one.ts"]);
    expect(drift.disappearedPaths).toEqual(["src/two.ts"]);
    expect(drift.changedPaths).toEqual(["src/one.ts", "src/two.ts"]);
    expect(drift.items).toEqual([
      { path: "src/one.ts", kind: "modified" },
      { path: "src/two.ts", kind: "disappeared" },
    ]);
    expect(filterFreshCommitPaths(["src/one.ts", "src/two.ts"], fresh)).toEqual(["src/one.ts"]);

    const missing = diffPreCommitSnapshot(reviewed, null);
    expect(missing.hasDrift).toBe(true);
    expect(missing.repoMissing).toBe(true);
    expect(missing.disappearedPaths).toEqual(["src/one.ts", "src/two.ts"]);
    expect(filterFreshCommitPaths(["src/one.ts", "src/two.ts"], null)).toEqual([]);
  });

  it("findMixedStagedFiles distinguishes MM/AM/RM from pure staged and pure unstaged entries", () => {
    const pureStaged = makeUnified(
      makeChange({ path: "a.ts", staged: true }),
      makeChange({ path: "a.ts", staged: true }),
      null,
    );
    const pureUnstaged = makeUnified(
      makeChange({ path: "b.ts", staged: false }),
      null,
      makeChange({ path: "b.ts", staged: false }),
    );
    const mixedMM = makeUnified(
      makeChange({ path: "c.ts", status: "modified", staged: false }),
      makeChange({ path: "c.ts", status: "modified", staged: true }),
      makeChange({ path: "c.ts", status: "modified", staged: false }),
    );
    const mixedAM = makeUnified(
      makeChange({ path: "d.ts", status: "added", staged: false }),
      makeChange({ path: "d.ts", status: "added", staged: true }),
      makeChange({ path: "d.ts", status: "modified", staged: false }),
    );

    expect(
      findMixedStagedFiles([pureStaged, pureUnstaged, mixedMM, mixedAM]).map((f) => f.path),
    ).toEqual(["c.ts", "d.ts"]);
  });
});
