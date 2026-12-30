import { describe, expect, it } from "vitest";
import type { GitBranchInfo, GitCommitFileStat, GitCommitLogPage } from "../bridge/types";
import {
  appendHistoryPage,
  branchHistoryExcludes,
  checkoutRef,
  defaultReviewBase,
  reviewBases,
  reviewFile,
  reviewingCheckout,
} from "./branch-review";

function makeBranchInfo(overrides: Partial<GitBranchInfo> = {}): GitBranchInfo {
  return {
    relPath: "app",
    name: "app",
    currentBranch: "feat/login",
    upstream: "origin/feat/login",
    remotes: ["origin"],
    pushRemote: "origin",
    localBranches: ["refs/heads/main", "refs/heads/feat/login", "refs/heads/fix/header"],
    remoteBranches: ["refs/remotes/origin/main", "refs/remotes/origin/dev", "refs/remotes/origin/feat/login"],
    defaultBranches: ["refs/remotes/origin/main"],
    defaultBase: "refs/remotes/origin/main",
    occupied: [],
    error: null,
    ...overrides,
  };
}

function makeLogPage(overrides: Partial<GitCommitLogPage> = {}): GitCommitLogPage {
  return {
    tip: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    head: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    branch: "feat/login",
    detached: false,
    upstream: "origin/feat/login",
    unpushedCommits: 1,
    commits: [
      {
        hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        shortHash: "aaaaaaa",
        subject: "feat: add login",
        body: "",
        authorName: "Dev",
        authoredAtMs: 1_700_000_000_000,
        parents: ["bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"],
        refs: [],
        pushed: false,
        isHead: true,
      },
    ],
    hasMore: true,
    hasUncommittedChanges: false,
    operationInProgress: false,
    ...overrides,
  };
}

describe("branch review helpers", () => {
  it("formats checkoutRef for attached branches and detached HEAD", () => {
    expect(checkoutRef({ branch: "feat/login", detached: false })).toBe("refs/heads/feat/login");
    expect(checkoutRef({ branch: "HEAD", detached: true })).toBe("HEAD");
  });

  it("only authorizes checkout mutations when ref, branch, tip, and head all match", () => {
    const repo = { branch: "feat/login", detached: false };
    const log = makeLogPage();
    expect(reviewingCheckout(repo, "refs/heads/feat/login", log)).toBe(true);
    // Sibling ref pointing at the same commit hash must remain read-only.
    expect(reviewingCheckout(repo, "refs/remotes/origin/feat/login", log)).toBe(false);
    expect(reviewingCheckout(repo, "refs/heads/main", log)).toBe(false);
    // Moved tip or empty repo must not authorize mutations.
    expect(reviewingCheckout(repo, "refs/heads/feat/login", makeLogPage({ tip: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }))).toBe(false);
    expect(reviewingCheckout(repo, "refs/heads/feat/login", makeLogPage({ head: null, tip: null }))).toBe(false);
    // Detached HEAD requires matching detached checkout ref.
    expect(
      reviewingCheckout({ branch: "HEAD", detached: true }, "HEAD", makeLogPage({ branch: "HEAD", detached: true })),
    ).toBe(true);
  });

  it("excludes the target branch from reviewBases and picks sensible default baselines", () => {
    const info = makeBranchInfo();
    const basesForFeature = reviewBases(info, "refs/heads/feat/login");
    expect(basesForFeature).not.toContain("refs/heads/feat/login");
    expect(defaultReviewBase(info, "refs/heads/feat/login")).toBe("refs/remotes/origin/main");

    // Reviewing main itself defaults to origin/main rather than main.
    expect(defaultReviewBase(info, "refs/heads/main")).toBe("refs/remotes/origin/main");

    // Reviewing origin/main falls back to local main or dev rather than itself.
    expect(defaultReviewBase(info, "refs/remotes/origin/main")).toBe("refs/heads/main");

    // Single-branch repo with no remotes yields null so the UI prompts pinning a commit.
    const single = makeBranchInfo({
      upstream: null,
      remotes: [],
      pushRemote: null,
      localBranches: ["refs/heads/main"],
      remoteBranches: [],
      defaultBranches: [],
      defaultBase: null,
    });
    expect(reviewBases(single, "refs/heads/main")).toEqual([]);
    expect(defaultReviewBase(single, "refs/heads/main")).toBeNull();
  });

  it("computes branchHistoryExcludes for feature branches while showing full history on trunk branches", () => {
    const info = makeBranchInfo({
      localBranches: ["refs/heads/main", "refs/heads/dev", "refs/heads/feat/login", "refs/heads/fix/header"],
      remoteBranches: ["refs/remotes/origin/main", "refs/remotes/origin/dev", "refs/remotes/origin/feat/login"],
    });

    // Feature branch excludes trunk refs (both local & remote) without excluding itself, its tracking ref, or sibling feature branches.
    expect(branchHistoryExcludes(info, "refs/heads/feat/login")).toEqual([
      "refs/heads/dev",
      "refs/heads/main",
      "refs/remotes/origin/dev",
      "refs/remotes/origin/main",
    ]);
    expect(branchHistoryExcludes(info, "refs/remotes/origin/feat/login")).toEqual([
      "refs/heads/dev",
      "refs/heads/main",
      "refs/remotes/origin/dev",
      "refs/remotes/origin/main",
    ]);

    // Trunk branches and detached HEAD show full history directly.
    expect(branchHistoryExcludes(info, "refs/heads/main")).toEqual([]);
    expect(branchHistoryExcludes(info, "refs/remotes/origin/main")).toEqual([]);
    expect(branchHistoryExcludes(info, "refs/heads/dev")).toEqual([]);
    expect(branchHistoryExcludes(info, "refs/remotes/origin/dev")).toEqual([]);
    expect(branchHistoryExcludes(info, "HEAD")).toEqual([]);

    // Custom default trunk branch is respected too.
    const customTrunk = makeBranchInfo({
      localBranches: ["refs/heads/release", "refs/heads/feat/a"],
      remoteBranches: ["refs/remotes/origin/release"],
      defaultBranches: ["refs/remotes/origin/release"],
      defaultBase: "refs/remotes/origin/release",
    });
    expect(branchHistoryExcludes(customTrunk, "refs/heads/feat/a")).toEqual([
      "refs/heads/release",
      "refs/remotes/origin/release",
    ]);
    expect(branchHistoryExcludes(customTrunk, "refs/heads/release")).toEqual([]);
  });

  it("maps commit file stats to single-repo and multi-repo workspace paths", () => {
    const stat: GitCommitFileStat = {
      path: "src/app.ts",
      oldPath: null,
      status: "modified",
      additions: 12,
      deletions: 3,
    };
    expect(reviewFile(".", stat).workspaceRelPath).toBe("src/app.ts");
    expect(reviewFile("services/api", stat).workspaceRelPath).toBe("services/api/src/app.ts");
  });

  it("merges history pages when metadata matches and rejects pages after a ref move", () => {
    const first = makeLogPage();
    const second = makeLogPage({
      commits: [
        first.commits[0],
        {
          ...first.commits[0],
          hash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          shortHash: "bbbbbbb",
          subject: "chore: init",
          parents: [],
          pushed: true,
          isHead: false,
        },
      ],
      hasMore: false,
    });
    const merged = appendHistoryPage(first, second);
    expect(merged?.commits.map(c => c.hash)).toEqual([
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    ]);
    expect(merged?.hasMore).toBe(false);

    // Reject appending when the selected branch tip or unpushed count drifted.
    expect(appendHistoryPage(first, makeLogPage({ tip: "cccccccccccccccccccccccccccccccccccccccc" }))).toBeNull();
    expect(appendHistoryPage(first, makeLogPage({ unpushedCommits: 2 }))).toBeNull();
  });
});
