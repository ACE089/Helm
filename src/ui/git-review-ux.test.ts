import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Bridge, GitCommitItem, GitDiffHunk, RepoFileChange, RepoSummary, WorkspaceGitSnapshot } from "../bridge/types";
import { extractDiffChangeBlocks } from "../git/diff-context";
import { getFileReadStatus, summarizeReadProgress, useReviewStore } from "../review/store";
import { FlatReviewFilesView } from "./FlatReviewFilesView";
import { BranchDiffStream } from "./BranchDiffStream";
import { BranchCompareBar, CommitRow, GitBranchReview } from "./GitBranchReview";
import {
  GitDiffViewer,
  InlineGitDiffPreview,
  resolveGitDiffDisplayDirMeta,
  revertWorkspaceDiffBlock,
  reviewReadProgressKey,
  shouldConsumeDiscardEscape,
} from "./GitDiffViewer";
import { mergeRepoFiles } from "./ReviewPane";
import { pendingComparisonTips } from "./use-branch-history";
import { diffTargetKey } from "./use-file-diff";

function makeChange(overrides: Partial<RepoFileChange>): RepoFileChange {
  return {
    path: "src/index.ts",
    oldPath: null,
    workspaceRelPath: "repo-a/src/index.ts",
    status: "modified",
    staged: false,
    additions: 10,
    deletions: 2,
    worktreeHash: "hash-v1",
    ...overrides,
  };
}

function makeRepo(overrides: Partial<RepoSummary> = {}): RepoSummary {
  const staged = overrides.staged ?? [
    makeChange({
      path: "src/index.ts",
      workspaceRelPath: "repo-a/src/index.ts",
      staged: true,
      additions: 4,
      deletions: 1,
    }),
  ];
  const unstaged = overrides.unstaged ?? [
    makeChange({
      path: "src/index.ts",
      workspaceRelPath: "repo-a/src/index.ts",
      staged: false,
      additions: 7,
      deletions: 3,
    }),
    makeChange({
      path: "src/deleted.ts",
      workspaceRelPath: "repo-a/src/deleted.ts",
      status: "deleted",
      staged: false,
      additions: 0,
      deletions: 12,
    }),
  ];
  return {
    relPath: "repo-a",
    name: "repo-a",
    absPath: "/path/to/workspace/repo-a",
    branch: "main",
    detached: false,
    upstream: "origin/main",
    ahead: 0,
    behind: 0,
    unpushedCommits: 0,
    hasHead: true,
    staged,
    unstaged,
    totalChanged: 2,
    additions: 11,
    deletions: 16,
    error: null,
    ...overrides,
  };
}

describe("branch comparison while loading", () => {
  const refs = { cwd: "/path/to/workspace", rel: ".", target: "refs/heads/main", base: "refs/heads/topic", revision: 3 };
  const targetTip = { hash: "a".repeat(40), shortHash: "aaaaaaa", subject: "First", authorName: "Test", authoredAtMs: 1 };
  const baseTip = { ...targetTip, hash: "b".repeat(40), shortHash: "bbbbbbb", subject: "Second" };
  const previous = { ...refs, data: { targetTip, baseTip, files: [] } };

  it("swaps just the tip cards and never presents the previous diff in reverse", () => {
    expect(pendingComparisonTips(previous, { ...refs, target: refs.base, base: refs.target }))
      .toEqual({ targetTip: baseTip, baseTip: targetTip });
    expect(pendingComparisonTips(previous, { ...refs, base: "refs/heads/other" }))
      .toEqual({ targetTip, baseTip: undefined });
  });

  it("does not recycle stale tips across revisions, workspaces or repositories", () => {
    for (const change of [{ cwd: "/path/to/another" }, { rel: "repo-b" }, { revision: 4 }, { base: null }]) {
      expect(pendingComparisonTips(previous, { ...refs, ...change })).toEqual({});
    }
    expect(pendingComparisonTips({ ...previous, rel: "repo-a" }, { ...refs, rel: "repo-b" })).toEqual({});
    expect(pendingComparisonTips(undefined, refs)).toEqual({});
  });
});

describe("branch review commit rows", () => {
  function renderRow(overrides: Partial<GitCommitItem>, expanded = false) {
    const hash = overrides.hash ?? "a".repeat(40);
    const commit: GitCommitItem = {
      hash, shortHash: hash.slice(0, 9), authorName: "Demo Editor", authoredAtMs: 1_700_000_000_000,
      subject: "fix: restore selection", body: "", parents: ["b".repeat(40)], refs: [],
      isHead: false, pushed: true, ...overrides,
    };
    return renderToStaticMarkup(createElement(CommitRow, {
      commit, target: "refs/heads/main", expanded, select: () => {},
    }));
  }

  it("mounts commit details only for the expanded row", () => {
    expect(renderRow({})).not.toContain("branch-commit-detail");
    expect(renderRow({}, true)).toContain("branch-commit-detail");
  });

  it("keeps the same author color across commits and distinguishes authors with matching initials", () => {
    const hue = (html: string) => html.match(/--author-hue:(\d+)/)?.[1];
    const first = renderRow({ authorName: "Demo Editor" });
    const second = renderRow({ authorName: " demo   EDITOR ", hash: "c".repeat(40) }, true);
    expect(hue(first)).toBeDefined();
    expect(hue(second)).toBe(hue(first));
    expect(hue(renderRow({ authorName: "Demo Engineer" }))).not.toBe(hue(first));
  });

  it.each([
    ["测试甲", "试甲"], ["demo.editor", "DE"], ["developer", "D"], ["👩‍💻", "👩‍💻"], [" ", "?"],
  ])("shows a decorative monogram and retains the author label for %s", (authorName, initials) => {
    const html = renderRow({ authorName });
    expect(html).toMatch(/<span aria-hidden="true" class="branch-commit-avatar"/);
    expect(html).toContain(`>${initials}</span>`);
    expect(html).toContain(`>${authorName.trim() || "未知"}</span>`);
  });

  it("retains the description, full hash action and push status next to the author metadata", () => {
    const html = renderRow({ isHead: true, pushed: false, body: "More detail" });
    expect(html).toContain('aria-label="展开提交说明"');
    expect(html).toContain(">HEAD</span>");
    expect(html).toContain(">未推送</span>");
    expect(html).toContain(`aria-label="复制完整哈希 ${"a".repeat(40)}"`);
    expect(html).toContain(">aaaaaaaaa</span>");
  });

  it("hides local branch tips without hiding HEAD, remote branches or merge status", () => {
    const refs = [{ kind: "local", name: "feat/other" }] as const;
    expect(renderRow({ refs: [...refs] })).not.toContain("branch-commit-refs");
    const shared = renderRow({ isHead: true, refs: [...refs, { kind: "remote", name: "origin/main" }] });
    expect(shared).not.toContain("feat/other");
    expect(shared).toContain(">HEAD</span>");
    expect(shared).toContain(">origin/main</span>");
    expect(renderRow({ refs: [...refs], parents: ["b", "c"] })).toContain(">合并</span>");
  });

  it("prefers tags over remote branches", () => {
    const refs = [{ kind: "local", name: "main" }] as const;
    const html = renderRow({ refs: [...refs, { kind: "remote", name: "origin/main" }, { kind: "tag", name: "v1.0" }] });
    expect(html).toContain(">v1.0</span>");
    expect(html).not.toContain("origin/main");
  });
});

describe("Git review UX regressions", () => {
  it("keeps diffTargetKey stable across live edits to the same file so refreshes do not flash empty", () => {
    const before = diffTargetKey("/path/to/workspace", "repo-a", "src/index.ts", false);
    const afterEdit = diffTargetKey("/path/to/workspace", "repo-a", "src/index.ts", false);
    const stagedSide = diffTargetKey("/path/to/workspace", "repo-a", "src/index.ts", true);
    const otherRepo = diffTargetKey("/path/to/workspace", "repo-b", "src/index.ts", false);

    expect(before).toBe(afterEdit);
    expect(before).not.toBe(stagedSide);
    expect(before).not.toBe(otherRepo);
  });

  it("preserves both staged and unstaged entries in mergeRepoFiles for partially staged files", () => {
    const repo = makeRepo();
    const merged = mergeRepoFiles(repo);
    const partial = merged.find((item) => item.path === "src/index.ts");
    const unstagedOnly = merged.find((item) => item.path === "src/deleted.ts");

    expect(partial).toBeDefined();
    expect(partial?.hasStaged).toBe(true);
    expect(partial?.stagedFile?.staged).toBe(true);
    expect(partial?.unstagedFile?.staged).toBe(false);
    expect(partial?.additions).toBe(11);
    expect(partial?.deletions).toBe(4);

    expect(unstagedOnly?.stagedFile).toBeNull();
    expect(unstagedOnly?.unstagedFile?.staged).toBe(false);
  });

  it("renders a staged/unstaged switcher and multi-repo badge in GitDiffViewer for partially staged files", () => {
    const repo = makeRepo();
    const html = renderToStaticMarkup(
      createElement(GitDiffViewer, {
        cwd: "/path/to/workspace",
        repo,
        file: repo.unstaged[0],
        stagedFile: repo.staged[0],
        unstagedFile: repo.unstaged[0],
        isWide: true,
        onAfterMutate: () => {},
        tabId: "tab-1",
      }),
    );

    expect(html).toContain("切换暂存状态对比");
    expect(html).toContain("未暂存");
    expect(html).toContain("已暂存");
    expect(html).toContain("repo-a");
  });

  it("renders a staged/unstaged switcher in InlineGitDiffPreview for partially staged files", () => {
    const repo = makeRepo();
    const html = renderToStaticMarkup(
      createElement(InlineGitDiffPreview, {
        cwd: "/path/to/workspace",
        repo,
        file: repo.unstaged[0],
        stagedFile: repo.staged[0],
        unstagedFile: repo.unstaged[0],
      }),
    );

    expect(html).toContain("切换暂存状态对比");
    expect(html).toContain("未暂存");
    expect(html).toContain("已暂存");
  });

  it("keeps rendered files visible with a retryable alert banner on transient snapshot refresh error, shows partial staging badge, and hides jump button for deleted files", () => {
    const repo = makeRepo();
    const snapshot: WorkspaceGitSnapshot = {
      cwd: "/path/to/workspace",
      repos: [repo],
      totalChangedFiles: 2,
      totalAdditions: 11,
      totalDeletions: 16,
      scannedAtMs: 1_700_000_000_000,
    };

    const html = renderToStaticMarkup(
      createElement(FlatReviewFilesView, {
        cwd: "/path/to/workspace",
        snapshot,
        refreshing: false,
        snapshotError: "index.lock exists",
        onRefresh: () => {},
        onJumpToFile: () => {},
        revealKey: null,
        revealSeq: 0,
        onSwitchToSession: () => {},
        sessionFileCount: 0,
      }),
    );

    // Loaded files remain visible rather than being wiped by the transient refresh error.
    expect(html).toContain("index.ts");
    expect(html).toContain("deleted.ts");
    expect(html).toContain("index.lock exists");
    expect(html).toContain("重试");
    expect(html).toContain("部分暂存");
    // Jump-to-source button is available for modified index.ts, but omitted for deleted.ts.
    expect(html).toContain('aria-label="跳转到 index.ts"');
    expect(html).not.toContain('aria-label="跳转到 deleted.ts"');
  });

  it("guards GitDiffViewer discard Escape against IME, defaultPrevented, inert/hidden roots, editable targets, and foreground overlays", () => {
    const makeRoot = (opts?: {
      inert?: boolean;
      rectCount?: number;
      overlays?: Array<{ closest?: (selector: string) => unknown }>;
      activeElement?: unknown;
    }) => ({
      closest: (selector: string) => (selector === "[inert]" && opts?.inert ? {} : null),
      getClientRects: () => ({ length: opts?.rectCount ?? 1 }),
      ownerDocument: {
        querySelectorAll: (selector: string) => {
          expect(selector).toContain('[role="dialog"]');
          expect(selector).toContain("dialog[open]");
          expect(selector).toContain('[role="menu"]');
          expect(selector).toContain('[role="listbox"]');
          expect(selector).toContain(".git-menu");
          expect(selector).toContain("[data-sidebar-menu]");
          expect(selector).toContain(".mention-deck__menu");
          return opts?.overlays ?? [];
        },
        activeElement: opts?.activeElement ?? null,
      },
    });

    const activeOverlay = { closest: () => null };
    const inertOverlay = { closest: (selector: string) => (selector === "[inert]" ? {} : null) };

    expect(shouldConsumeDiscardEscape({ key: "Escape" }, makeRoot())).toBe(true);
    expect(shouldConsumeDiscardEscape({ key: "Enter" }, makeRoot())).toBe(false);
    expect(shouldConsumeDiscardEscape({ key: "Escape", isComposing: true }, makeRoot())).toBe(false);
    expect(shouldConsumeDiscardEscape({ key: "Escape", keyCode: 229 }, makeRoot())).toBe(false);
    expect(shouldConsumeDiscardEscape({ key: "Escape", defaultPrevented: true }, makeRoot())).toBe(false);
    expect(shouldConsumeDiscardEscape({ key: "Escape" }, null)).toBe(false);
    expect(shouldConsumeDiscardEscape({ key: "Escape" }, makeRoot({ inert: true }))).toBe(false);
    expect(shouldConsumeDiscardEscape({ key: "Escape" }, makeRoot({ rectCount: 0 }))).toBe(false);
    expect(shouldConsumeDiscardEscape({ key: "Escape" }, makeRoot({ overlays: [activeOverlay] }))).toBe(false);
    // Overlays inside an [inert] subtree must not block Escape on the active diff viewer.
    expect(shouldConsumeDiscardEscape({ key: "Escape" }, makeRoot({ overlays: [inertOverlay] }))).toBe(true);
    expect(
      shouldConsumeDiscardEscape(
        { key: "Escape" },
        makeRoot({ overlays: [inertOverlay, activeOverlay] }),
      ),
    ).toBe(false);
    expect(
      shouldConsumeDiscardEscape({ key: "Escape", target: { tagName: "INPUT" } }, makeRoot()),
    ).toBe(false);
    expect(
      shouldConsumeDiscardEscape({ key: "Escape" }, makeRoot({ activeElement: { isContentEditable: true } })),
    ).toBe(false);
  });

  it("isolates read progress between unstaged and staged sides of partially staged files without false stale_updated", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    });
    useReviewStore.getState().resetForTest();
    try {
      const wsPath = "repo-a/src/index.ts";
      expect(reviewReadProgressKey(wsPath, false, true)).toBe(wsPath);
      expect(reviewReadProgressKey(wsPath, false, false)).toBe(wsPath);

      const unstagedKey = reviewReadProgressKey(wsPath, true, false);
      const stagedKey = reviewReadProgressKey(wsPath, true, true);
      expect(unstagedKey).toBe(wsPath);
      expect(stagedKey).toBe(`${wsPath}::staged`);

      useReviewStore.getState().markFileRead({
        sessionKey: "s-partial",
        workspaceRelPath: unstagedKey,
        read: true,
        worktreeHash: null,
        diffFingerprint: "fp-unstaged-v1",
        hunkFingerprints: ["h-u1"],
      });

      const afterUnstagedRead = useReviewStore.getState().readProgressBySession["s-partial"];
      expect(
        getFileReadStatus(afterUnstagedRead?.[stagedKey], {
          worktreeHash: null,
          diffFingerprint: "fp-staged-v1",
          hunkFingerprints: ["h-s1"],
        }),
      ).toBe("unread");

      useReviewStore.getState().markFileRead({
        sessionKey: "s-partial",
        workspaceRelPath: stagedKey,
        read: true,
        worktreeHash: null,
        diffFingerprint: "fp-staged-v1",
        hunkFingerprints: ["h-s1"],
      });

      const afterBothRead = useReviewStore.getState().readProgressBySession["s-partial"];
      expect(
        getFileReadStatus(afterBothRead?.[unstagedKey], {
          worktreeHash: null,
          diffFingerprint: "fp-unstaged-v1",
          hunkFingerprints: ["h-u1"],
        }),
      ).toBe("read");
      expect(
        getFileReadStatus(afterBothRead?.[stagedKey], {
          worktreeHash: null,
          diffFingerprint: "fp-staged-v1",
          hunkFingerprints: ["h-s1"],
        }),
      ).toBe("read");
      // Editing unstaged content invalidates only the unstaged side.
      expect(
        getFileReadStatus(afterBothRead?.[unstagedKey], {
          worktreeHash: null,
          diffFingerprint: "fp-unstaged-v2",
          hunkFingerprints: ["h-u2"],
        }),
      ).toBe("stale_updated");
      expect(
        getFileReadStatus(afterBothRead?.[stagedKey], {
          worktreeHash: null,
          diffFingerprint: "fp-staged-v1",
          hunkFingerprints: ["h-s1"],
        }),
      ).toBe("read");

      const summary = summarizeReadProgress(
        [{ workspaceRelPath: wsPath, worktreeHash: null, diffFingerprint: "fp-unstaged-v1" }],
        afterBothRead,
      );
      expect(summary.readCount).toBe(1);
      expect(summary.updatedCount).toBe(0);
    } finally {
      useReviewStore.getState().resetForTest();
      vi.unstubAllGlobals();
    }
  });

  it("omits empty flex-1 directory spacer for multi-repo root files in GitDiffViewer", () => {
    expect(resolveGitDiffDisplayDirMeta({ relPath: "repo-a", name: "repo-a" }, "")).toBe("");
    expect(resolveGitDiffDisplayDirMeta({ relPath: "repo-a", name: "repo-a" }, "src")).toBe("src");
    expect(resolveGitDiffDisplayDirMeta({ relPath: ".", name: "helm" }, "")).toBe("helm");
    expect(resolveGitDiffDisplayDirMeta({ relPath: ".", name: "helm" }, "src")).toBe("helm · src");

    const rootFile = makeChange({
      path: "README.md",
      workspaceRelPath: "repo-a/README.md",
    });
    const repo = makeRepo({ staged: [], unstaged: [rootFile], totalChanged: 1 });
    const html = renderToStaticMarkup(
      createElement(GitDiffViewer, {
        cwd: "/path/to/workspace",
        repo,
        file: rootFile,
        isWide: true,
        onAfterMutate: () => {},
        tabId: "tab-1",
      }),
    );

    expect(html).toContain("README.md");
    expect(html).toContain("repo-a");
    expect(html).not.toContain('title="repo-a/README.md" class="hidden min-w-0 flex-1');
  });

  it("reverts a single change block cleanly across single-repo and multi-repo workspaces, preserving CRLF and rejecting conflicts", async () => {
    const hunk: GitDiffHunk = {
      header: "@@ -1,4 +1,5 @@",
      sectionHeading: "",
      oldStart: 1,
      oldCount: 4,
      newStart: 1,
      newCount: 5,
      lines: [
        { type: "context", oldLine: 1, newLine: 1, text: "line 1" },
        { type: "del", oldLine: 2, newLine: null, text: "old line 2" },
        { type: "add", oldLine: null, newLine: 2, text: "new line 2" },
        { type: "context", oldLine: 3, newLine: 3, text: "line 3" },
        { type: "add", oldLine: null, newLine: 4, text: "added line 4" },
        { type: "context", oldLine: 4, newLine: 5, text: "line 5" },
      ],
    };
    const blocks = extractDiffChangeBlocks(hunk, 0);
    expect(blocks).toHaveLength(2);

    const diskContentByPath = new Map<string, { content: string; stamp: string }>([
      [
        "src/index.ts",
        {
          content: "line 1\nnew line 2\nline 3\nadded line 4\nline 5\n",
          stamp: "stamp-single-v1",
        },
      ],
      [
        "repo-a/src/index.ts",
        {
          content: "line 1\r\nnew line 2\r\nline 3\r\nadded line 4\r\nline 5\r\n",
          stamp: "stamp-multi-v1",
        },
      ],
    ]);

    const written: Array<{ path: string; content: string; expectedStamp: string | null | undefined }> = [];
    const io: Pick<Bridge, "readWorkspaceFile" | "writeWorkspaceFile"> = {
      readWorkspaceFile: async (_cwd, relPath) => {
        const entry = diskContentByPath.get(relPath);
        if (!entry) throw new Error(`missing ${relPath}`);
        return {
          path: relPath,
          name: "index.ts",
          size: entry.content.length,
          isBinary: false,
          isImage: false,
          truncated: false,
          content: entry.content,
          mediaType: null,
          imageData: null,
          language: "typescript",
          stamp: entry.stamp,
        };
      },
      writeWorkspaceFile: async (_cwd, relPath, content, expectedStamp) => {
        if (expectedStamp === "stamp-conflict") {
          throw { code: "file_conflict", message: "conflict" };
        }
        written.push({ path: relPath, content, expectedStamp });
        return { path: relPath, size: content.length, stamp: `${expectedStamp ?? "none"}->v2` };
      },
    };

    for (const wsSourcePath of diskContentByPath.keys()) {
      for (const partial of [{ truncated: true, size: 2 * 1024 * 1024 + 1 }, { stamp: null }]) {
        const result = await revertWorkspaceDiffBlock({
          cwd: "/path/to/workspace", wsSourcePath, hunk, block: blocks[0],
          io: {
            ...io,
            readWorkspaceFile: async (cwd, path) => ({ ...await io.readWorkspaceFile(cwd, path), ...partial }),
          },
        });
        expect(result.ok).toBe(false);
      }
    }
    expect(written).toEqual([]);

    // Single-repo: revert only the second (added) block, leaving the first (modified) block intact.
    const singleRes = await revertWorkspaceDiffBlock({
      cwd: "/path/to/workspace",
      wsSourcePath: "src/index.ts",
      hunk,
      block: blocks[1],
      io,
    });
    expect(singleRes).toEqual({
      ok: true,
      text: "line 1\nnew line 2\nline 3\nline 5\n",
      eol: "\n",
      stamp: "stamp-single-v1->v2",
    });
    expect(written[0]).toEqual({
      path: "src/index.ts",
      content: "line 1\nnew line 2\nline 3\nline 5\n",
      expectedStamp: "stamp-single-v1",
    });

    // Multi-repo with CRLF: revert only the first (modified) block, preserving CRLF and the second block.
    const multiRes = await revertWorkspaceDiffBlock({
      cwd: "/path/to/workspace",
      wsSourcePath: "repo-a/src/index.ts",
      hunk,
      block: blocks[0],
      io,
    });
    expect(multiRes).toEqual({
      ok: true,
      text: "line 1\nold line 2\nline 3\nadded line 4\nline 5\n",
      eol: "\r\n",
      stamp: "stamp-multi-v1->v2",
    });
    expect(written[1]).toEqual({
      path: "repo-a/src/index.ts",
      content: "line 1\r\nold line 2\r\nline 3\r\nadded line 4\r\nline 5\r\n",
      expectedStamp: "stamp-multi-v1",
    });

    // External conflict returns { ok: false, conflict: true } instead of throwing.
    diskContentByPath.set("src/index.ts", {
      content: "line 1\nnew line 2\nline 3\nadded line 4\nline 5\n",
      stamp: "stamp-conflict",
    });
    const conflictRes = await revertWorkspaceDiffBlock({
      cwd: "/path/to/workspace",
      wsSourcePath: "src/index.ts",
      hunk,
      block: blocks[0],
      io,
    });
    expect(conflictRes.ok).toBe(false);
    if (!conflictRes.ok) {
      expect(conflictRes.conflict).toBe(true);
    }
  });

  it("renders file stepping and read toggle controls in GitDiffViewer for branch review diffs", () => {
    const repo = makeRepo();
    const html = renderToStaticMarkup(
      createElement(GitDiffViewer, {
        cwd: "/path/to/workspace",
        repo,
        file: repo.unstaged[0],
        isWide: false,
        showBackButton: true,
        onBack: () => {},
        onAfterMutate: () => {},
        tabId: "tab-branch",
        readOnlySnapshot: true,
        fileNavigation: { index: 1, count: 5, onSelect: () => {} },
        readToggle: { read: true, onToggle: () => {} },
      }),
    );

    expect(html).toContain("上一个文件");
    expect(html).toContain("下一个文件");
    expect(html).toContain("2/5");
    expect(html).toContain("标为未读");
    expect(html).toContain("返回文件列表");
  });

  it("renders BranchCompareBar as a two-row graph without inline role labels, with tips, swap, and pinned reset", () => {
    const targetHash = "1".repeat(40);
    const baseHash = "2".repeat(40);
    const html = renderToStaticMarkup(
      createElement(BranchCompareBar, {
        target: "refs/heads/feat/review",
        targetOptions: [
          { key: "refs/heads/feat/review", label: "feat/review", tick: true },
          { key: "refs/remotes/origin/main", label: "origin/main" },
        ],
        onSelectTarget: () => {},
        base: "refs/remotes/origin/main",
        baseOptions: [{ key: "refs/remotes/origin/main", label: "origin/main", tick: true }],
        onSelectBase: () => {},
        pinned: false,
        canResetPinned: false,
        onClearPinnedBase: () => {},
        canSwap: true,
        onSwap: () => {},
        canPickCommitBase: true,
        onPickCommitBase: () => {},
        targetTip: {
          hash: targetHash,
          shortHash: "1111111",
          subject: "feat: tighten review header",
          authorName: "Demo Editor",
          authoredAtMs: 1_700_000_000_000,
        },
        baseTip: {
          hash: baseHash,
          shortHash: "2222222",
          subject: "chore: cut release",
          authorName: "测试甲",
          authoredAtMs: 1_699_999_000_000,
        },
      }),
    );

    expect(html).not.toContain("branch-role-label");
    expect(html).toContain("branch-compare-graph");
    expect(html).toContain('data-swappable="true"');
    expect(html).toContain('data-has-tips="true"');
    expect(html).toContain('aria-label="互换上下分支"');
    // Top row is the target branch whose changes are shown; bottom row is the base ref.
    expect(html.indexOf("feat/review")).toBeLessThan(html.indexOf("origin/main"));
    expect(html).toContain("feat: tighten review header");
    expect(html).toContain("chore: cut release");
    expect(html).toContain(`aria-label="复制完整哈希 ${targetHash}"`);
    expect(html).toContain(`aria-label="复制完整哈希 ${baseHash}"`);
    expect(html).toContain(">1111111</span>");
    expect(html).toContain(">2222222</span>");

    const pinnedHtml = renderToStaticMarkup(
      createElement(BranchCompareBar, {
        target: "refs/heads/feat/review",
        targetOptions: [{ key: "refs/heads/feat/review", label: "feat/review", tick: true }],
        onSelectTarget: () => {},
        base: baseHash,
        baseNote: "chore: cut release",
        baseOptions: [{ key: baseHash, label: baseHash.slice(0, 10), tick: true }],
        onSelectBase: () => {},
        pinned: true,
        canResetPinned: true,
        onClearPinnedBase: () => {},
        canSwap: false,
        onSwap: () => {},
        canPickCommitBase: true,
        onPickCommitBase: () => {},
        loadingTips: true,
      }),
    );

    expect(pinnedHtml).toContain('data-swappable="false"');
    expect(pinnedHtml).toContain("branch-picker-pinned");
    expect(pinnedHtml).toContain('aria-label="恢复默认基线"');
    expect(pinnedHtml).not.toContain('aria-label="互换上下分支"');
    expect(pinnedHtml).toContain("branch-compare-tip-loading");
  });

  it("renders GitBranchReview toolbar cleanly for both single-repo and multi-repo workspaces", () => {
    const repoA = makeRepo({ relPath: ".", name: "demo-repo", branch: "feat/review" });
    const singleSnap: WorkspaceGitSnapshot = {
      cwd: "/path/to/workspace",
      repos: [repoA],
      totalChangedFiles: 0,
      totalAdditions: 0,
      totalDeletions: 0,
      scannedAtMs: 1_700_000_000_000,
    };
    const singleHtml = renderToStaticMarkup(
      createElement(GitBranchReview, {
        cwd: "/path/to/workspace",
        tabId: "tab-1",
        snapshot: singleSnap,
        snapshotError: null,
        revision: 0,
        aiBusy: false,
        isWide: true,
        onJumpToFile: () => {},
        onChanged: () => {},
      }),
    );
    expect(singleHtml).toContain("demo-repo");
    expect(singleHtml).toContain("feat/review");
    expect(singleHtml).toContain("提交列表");
    expect(singleHtml).toContain("基线对比");
    // Single-repo displays repo name as plain text rather than a repo picker button.
    expect(singleHtml).not.toContain('aria-label="仓库 · demo-repo"');

    const repoB = makeRepo({ relPath: "service-b", name: "service-b", branch: "main", unpushedCommits: 2 });
    const multiSnap: WorkspaceGitSnapshot = {
      cwd: "/path/to/workspace",
      repos: [makeRepo({ relPath: "service-a", name: "service-a", branch: "feat/a" }), repoB],
      totalChangedFiles: 0,
      totalAdditions: 0,
      totalDeletions: 0,
      scannedAtMs: 1_700_000_000_000,
    };
    const multiHtml = renderToStaticMarkup(
      createElement(GitBranchReview, {
        cwd: "/path/to/workspace",
        tabId: "tab-1",
        snapshot: multiSnap,
        snapshotError: null,
        revision: 0,
        aiBusy: false,
        isWide: true,
        initialRepoRelPath: "service-b",
        initialRepoSeq: 1,
        onJumpToFile: () => {},
        onChanged: () => {},
      }),
    );
    expect(multiHtml).toContain('aria-label="仓库 · service-b"');
    expect(multiHtml).toContain('aria-label="审查分支 · main"');
  });

  it("renders BranchDiffStream with right-side diff collapse and shows expand-left only when sidebar is collapsed", () => {
    const repo = makeRepo({ relPath: "repo-a", name: "repo-a", branch: "feat/stream" });
    const files = [
      { path: "src/alpha.ts", oldPath: null, status: "modified" as const, additions: 12, deletions: 4 },
      { path: "src/beta.ts", oldPath: null, status: "added" as const, additions: 30, deletions: 0 },
    ];
    const wideHtml = renderToStaticMarkup(
      createElement(BranchDiffStream, {
        cwd: "/path/to/workspace",
        tabId: "tab-stream",
        repo,
        rangeKey: "base..target",
        baseTree: "1111111111111111111111111111111111111111",
        targetTree: "2222222222222222222222222222222222222222",
        files,
        activePath: "src/alpha.ts",
        scrollRequest: null,
        progressKey: "branch-stream-key",
        isWide: true,
        sidebarCollapsed: false,
        onToggleSidebar: () => {},
        onCloseDiff: () => {},
        onActivePathChange: () => {},
        onSelectFileIndex: () => {},
        loadTreeDiff: async () => { throw new Error("not called in SSR"); },
      }),
    );
    expect(wideHtml).not.toContain("收起左侧列表");
    expect(wideHtml).not.toContain("展开左侧列表");
    expect(wideHtml).toContain("收起右侧 Diff");
    expect(wideHtml).toContain("alpha.ts");
    expect(wideHtml).toContain("beta.ts");
    expect(wideHtml).toContain("1/2");
    expect(wideHtml).toContain("并排");

    const collapsedHtml = renderToStaticMarkup(
      createElement(BranchDiffStream, {
        cwd: "/path/to/workspace",
        tabId: "tab-stream",
        repo,
        rangeKey: "base..target",
        baseTree: "1111111111111111111111111111111111111111",
        targetTree: "2222222222222222222222222222222222222222",
        files,
        activePath: "src/beta.ts",
        scrollRequest: null,
        progressKey: "branch-stream-key",
        isWide: true,
        sidebarCollapsed: true,
        onToggleSidebar: () => {},
        onCloseDiff: () => {},
        onActivePathChange: () => {},
        onSelectFileIndex: () => {},
        loadTreeDiff: async () => { throw new Error("not called in SSR"); },
      }),
    );
    expect(collapsedHtml).toContain("展开左侧列表");
    expect(collapsedHtml).toContain("收起右侧 Diff");
    expect(collapsedHtml).toContain("2/2");
  });
});
