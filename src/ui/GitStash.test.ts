import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { RepoFileChange, RepoSummary } from "../bridge/types";
import type { StashGroup } from "../git/stash";
import {
  findSelectedDrift,
  formatBranchLabel,
  formatGroupSummary,
  formatRepoScopeLabel,
  getStashBlockCode,
  GitStashButton,
  repoSelectionState,
  resolveBadgeCount,
  stashFingerprint,
} from "./GitStash";

function makeFile(path: string, status: RepoFileChange["status"], staged = false): RepoFileChange {
  return {
    path,
    oldPath: null,
    workspaceRelPath: path,
    status,
    staged,
    additions: 1,
    deletions: 0,
  };
}

function makeRepo(overrides: Partial<RepoSummary> = {}): RepoSummary {
  return {
    relPath: "app",
    name: "app",
    absPath: "/path/to/workspace/app",
    branch: "main",
    detached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    unpushedCommits: 0,
    hasHead: true,
    indexStamp: "stamp-1",
    stashCount: 0,
    staged: [],
    unstaged: [],
    totalChanged: 0,
    additions: 0,
    deletions: 0,
    error: null,
    ...overrides,
  };
}

describe("GitStash feature helpers", () => {
  it("blocks push/pop under unavailable, merging, draft, no_head, and empty conditions", () => {
    const emptyDrafts = new Set<string>();
    const repoDrafts = new Set<string>(["app"]);

    expect(getStashBlockCode(null, emptyDrafts, "push")).toBe("unavailable");
    expect(getStashBlockCode(makeRepo({ error: "boom" }), emptyDrafts, "push")).toBe("unavailable");
    expect(getStashBlockCode(makeRepo({ indexStamp: undefined }), emptyDrafts, "pop")).toBe("unavailable");
    expect(
      getStashBlockCode(makeRepo({ mergeHead: "abc", unstaged: [makeFile("a.ts", "modified")] }), emptyDrafts, "push"),
    ).toBe("merging");
    expect(
      getStashBlockCode(makeRepo({ unstaged: [makeFile("a.ts", "conflicted")] }), emptyDrafts, "pop"),
    ).toBe("merging");
    expect(
      getStashBlockCode(makeRepo({ unstaged: [makeFile("a.ts", "modified")] }), repoDrafts, "push"),
    ).toBe("draft");
    expect(getStashBlockCode(makeRepo(), repoDrafts, "pop")).toBe("draft");
    expect(
      getStashBlockCode(makeRepo({ hasHead: false, unstaged: [makeFile("a.ts", "untracked")] }), emptyDrafts, "push"),
    ).toBe("no_head");
    expect(getStashBlockCode(makeRepo(), emptyDrafts, "push")).toBe("empty");
    expect(getStashBlockCode(makeRepo(), emptyDrafts, "pop")).toBeNull();
    // Dropping a stash does not touch working files, so drafts/merges/no_head do not block it.
    expect(getStashBlockCode(null, emptyDrafts, "drop")).toBe("unavailable");
    expect(getStashBlockCode(makeRepo({ error: "boom" }), emptyDrafts, "drop")).toBe("unavailable");
    expect(getStashBlockCode(makeRepo({ mergeHead: "abc", hasHead: false }), repoDrafts, "drop")).toBeNull();
  });

  it("computes tri-state file selection and excludes untracked files only when toggled off", () => {
    const files = [
      { path: "src/a.ts", untracked: false },
      { path: "src/b.ts", untracked: false },
      { path: "notes.tmp", untracked: true },
    ];
    const all = new Set(files.map((f) => f.path));
    expect(repoSelectionState(files, all, true)).toEqual({
      selectedPaths: ["src/a.ts", "src/b.ts", "notes.tmp"],
      eligibleCount: 3,
      state: "all",
    });
    expect(repoSelectionState(files, all, false)).toEqual({
      selectedPaths: ["src/a.ts", "src/b.ts"],
      eligibleCount: 2,
      state: "all",
    });
    expect(repoSelectionState(files, new Set(["src/a.ts", "notes.tmp"]), false)).toEqual({
      selectedPaths: ["src/a.ts"],
      eligibleCount: 2,
      state: "some",
    });
    expect(repoSelectionState([{ path: "only.tmp", untracked: true }], new Set(["only.tmp"]), false)).toEqual({
      selectedPaths: [],
      eligibleCount: 0,
      state: "none",
    });
  });

  it("resolves badge count from loaded groups for current cwd/sig and falls back cleanly", () => {
    const single = [makeRepo({ relPath: "a", stashCount: 2 })];
    const multi = [
      makeRepo({ relPath: "a", stashCount: 1 }),
      makeRepo({ relPath: "b", stashCount: 1 }),
    ];
    const sigMulti = stashFingerprint(multi);
    const group: StashGroup = {
      key: "g1",
      title: "feature",
      timestamp: 100,
      items: [
        { repo: multi[0], entry: { index: 0, oid: "1", subject: "On main: feature", timestamp: 100 } },
        { repo: multi[1], entry: { index: 0, oid: "2", subject: "On main: feature", timestamp: 100 } },
      ],
    };
    expect(resolveBadgeCount(single, { status: "idle", cwd: "/w", sig: "", groups: [] }, "/w", stashFingerprint(single))).toBe(2);
    expect(resolveBadgeCount(multi, { status: "ready", cwd: "/w", sig: sigMulti, groups: [group] }, "/w", sigMulti)).toBe(1);
    // Stale cwd must not leak group count into new cwd.
    expect(resolveBadgeCount(multi, { status: "ready", cwd: "/old", sig: sigMulti, groups: [group] }, "/new", sigMulti)).toBe(0);
  });

  it("detects drift only on selected repos and ignores unrelated repo changes", () => {
    const repoA = makeRepo({ relPath: "a", indexStamp: "s1", unstaged: [makeFile("a.ts", "modified")] });
    const repoB = makeRepo({ relPath: "b", indexStamp: "s2", unstaged: [makeFile("b.ts", "modified")] });
    const liveWithBChanged = [repoA, makeRepo({ relPath: "b", indexStamp: "s2-new", unstaged: [makeFile("b.ts", "modified")] })];
    expect(findSelectedDrift([repoA], liveWithBChanged, new Set(), "push")).toEqual({ drifted: false, blockCode: null });
    expect(findSelectedDrift([repoB], liveWithBChanged, new Set(), "push")).toEqual({ drifted: true, blockCode: null });
    expect(findSelectedDrift([repoA], liveWithBChanged, new Set(["a"]), "push")).toEqual({ drifted: true, blockCode: "draft" });
    // Drop drift ignores unrelated worktree indexStamp/draft changes, but catches stashCount changes.
    expect(findSelectedDrift([repoB], liveWithBChanged, new Set(["b"]), "drop")).toEqual({ drifted: false, blockCode: null });
    expect(
      findSelectedDrift(
        [makeRepo({ relPath: "a", stashCount: 1 })],
        [makeRepo({ relPath: "a", stashCount: 2 })],
        new Set(),
        "drop",
      ),
    ).toEqual({ drifted: true, blockCode: null });
  });

  it("formats group summaries, duplicate repo labels, and detached branches", () => {
    const repos = [
      makeRepo({ name: "web", relPath: "apps/web" }),
      makeRepo({ name: "web", relPath: "packages/web" }),
      makeRepo({ name: "api", relPath: "services/api" }),
    ];
    expect(formatRepoScopeLabel(repos[0], repos)).toBe("web (apps/web)");
    expect(formatRepoScopeLabel(repos[2], repos)).toBe("api");
    expect(formatBranchLabel(makeRepo({ branch: "abc1234", detached: true }))).toContain("abc1234");

    const multiGroup: StashGroup = {
      key: "g1",
      title: "checkout flow",
      timestamp: 100,
      items: [
        { repo: repos[0], entry: { index: 0, oid: "1", subject: "On main: checkout flow", timestamp: 100 } },
        { repo: repos[2], entry: { index: 1, oid: "2", subject: "On main: checkout flow", timestamp: 100 } },
      ],
    };
    expect(formatGroupSummary(multiGroup, repos)).toContain("web (apps/web)");
    expect(formatGroupSummary(multiGroup, repos)).toContain("api");

    const singleWorkspace = [makeRepo({ name: "solo", relPath: "." })];
    const nativeGroup: StashGroup = {
      key: "n1",
      title: "wip",
      timestamp: 100,
      items: [
        { repo: singleWorkspace[0], entry: { index: 0, oid: "1", subject: "WIP on dev: abc wip", timestamp: 100 } },
      ],
    };
    expect(formatGroupSummary(nativeGroup, singleWorkspace)).toBe("stash@{0} · dev");
  });

  it("renders a borderless tray button with compact badge and respects disabled", () => {
    const htmlWithCount = renderToStaticMarkup(
      createElement(GitStashButton, {
        cwd: "/path/to/workspace",
        repos: [makeRepo({ stashCount: 2 })],
        draftRepos: new Set<string>(),
        onChanged: vi.fn(),
      }),
    );
    expect(htmlWithCount).toContain("<svg");
    expect(htmlWithCount).toContain("M3.25 13.75h5.25l1.25 2h4.5l1.25-2h5.25");
    expect(htmlWithCount).toContain(">2<");
    expect(htmlWithCount).not.toContain("border ");

    const htmlZeroDisabled = renderToStaticMarkup(
      createElement(GitStashButton, {
        cwd: "/path/to/workspace",
        repos: [makeRepo({ stashCount: 0 })],
        disabled: true,
        draftRepos: new Set<string>(),
        onChanged: vi.fn(),
      }),
    );
    expect(htmlZeroDisabled).toContain("disabled");
    expect(htmlZeroDisabled).not.toContain("tabular-nums");
  });
});
