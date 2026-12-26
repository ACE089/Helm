import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { RepoSummary, WorkspaceGitSnapshot } from "../bridge/types";
import { FileTypeBadge } from "./FileTypeBadge";
import { FlatReviewFilesView } from "./FlatReviewFilesView";
import { GitDiffViewer } from "./GitDiffViewer";
import {
  gitStatusFileNameClass,
  gitStatusLabel,
  isTestFilePath,
  LineBar,
  LineCounts,
} from "./ReviewVisuals";

describe("ReviewVisuals helpers", () => {
  it("shows exact counts and keeps a small deletion visible in the five-part change bar", () => {
    const changes = { additions: 37, deletions: 1 };
    const counts = renderToStaticMarkup(createElement(LineCounts, changes));
    expect(counts).toContain("+37");
    expect(counts).toContain("−1");
    const bar = renderToStaticMarkup(createElement(LineBar, changes));
    expect(bar.match(/change-add/g)).toHaveLength(4);
    expect(bar.match(/change-del/g)).toHaveLength(1);
    expect(bar).toContain('aria-hidden="true"');
    expect(renderToStaticMarkup(createElement(LineBar, { additions: null, deletions: 0 }))).toBe("");
  });

  it("detects test files by directory scope and language naming conventions", () => {
    // Java/Maven/Gradle test directories (code and resources alike)
    expect(isTestFilePath("demo-console/src/test/resources/sample-fixtures/a.json")).toBe(true);
    expect(isTestFilePath("demo-console/src/test/resources/sample-fixtures/b.json")).toBe(true);
    expect(
      isTestFilePath("demo-console/src/test/java/com/demo/console/service/SessionSearchFilterTest.java"),
    ).toBe(true);
    expect(isTestFilePath("src-tauri/tests/acp_mock.rs")).toBe(true);
    expect(isTestFilePath("packages/app/__tests__/Header.tsx")).toBe(true);
    expect(isTestFilePath("spec/models/user.rb")).toBe(true);

    // Naming conventions outside test directories
    expect(isTestFilePath("SessionSearchFilterTest.java")).toBe(true);
    expect(isTestFilePath("SQLTest.java")).toBe(true);
    expect(isTestFilePath("OrderIT.java")).toBe(true);
    expect(isTestFilePath("src/ui/syntax-highlight.test.ts")).toBe(true);
    expect(isTestFilePath("src/ui/App.spec.tsx")).toBe(true);
    expect(isTestFilePath("pkg/handler_test.go")).toBe(true);
    expect(isTestFilePath("scripts/test_sync.py")).toBe(true);
    expect(isTestFilePath("src/lib_test.rs")).toBe(true);

    // Non-test production files
    expect(
      isTestFilePath("demo-console/src/main/resources/scripts/mysql/20260101-sample-audit-log.sql"),
    ).toBe(false);
    expect(
      isTestFilePath("demo-console/src/main/java/com/demo/console/service/SessionSearchFilter.java"),
    ).toBe(false);
    expect(isTestFilePath("src/contest/Main.java")).toBe(false);
    expect(isTestFilePath("src/main/java/Latest.java")).toBe(false);
    expect(isTestFilePath("src/main/java/GIT.java")).toBe(false);
    expect(isTestFilePath("")).toBe(false);
  });

  it("maps Git statuses to distinct IDEA-inspired filename classes and Chinese labels", () => {
    expect(gitStatusFileNameClass("modified")).toBe("git-file-modified");
    expect(gitStatusFileNameClass("added")).toBe("git-file-added");
    expect(gitStatusFileNameClass("untracked")).toBe("git-file-untracked");
    expect(gitStatusFileNameClass("deleted")).toBe("git-file-deleted");
    expect(gitStatusFileNameClass("renamed")).toBe("git-file-renamed");
    expect(gitStatusFileNameClass("copied")).toBe("git-file-renamed");
    expect(gitStatusFileNameClass("conflicted")).toBe("git-file-conflicted");

    expect(gitStatusLabel("modified")).toBe("已修改");
    expect(gitStatusLabel("added")).toBe("新增");
    expect(gitStatusLabel("untracked")).toBe("未跟踪");
    expect(gitStatusLabel("deleted")).toBe("已删除");
  });

  it("renders distinct FileTypeBadge icons for java, sql, json, and config/build files", () => {
    const javaSvg = renderToStaticMarkup(createElement(FileTypeBadge, { fileName: "SessionSearchFilter.java" }));
    const sqlSvg = renderToStaticMarkup(createElement(FileTypeBadge, { fileName: "20260101-sample-audit-log.sql" }));
    const jsonSvg = renderToStaticMarkup(createElement(FileTypeBadge, { fileName: "a.json" }));
    const dockerSvg = renderToStaticMarkup(createElement(FileTypeBadge, { fileName: "Dockerfile.prod" }));

    expect(javaSvg).not.toBe(sqlSvg);
    expect(javaSvg).not.toBe(jsonSvg);
    expect(sqlSvg).not.toBe(jsonSvg);
    expect(dockerSvg).toContain("DK");
  });

  it("renders FlatReviewFilesView with file-type icons, status-colored filenames, and test row tints without M/U badges", () => {
    const repo: RepoSummary = {
      relPath: "demo-console",
      absPath: "/demo/demo-console",
      name: "demo-console",
      branch: "feature",
      upstream: null,
      detached: false,
      ahead: 0,
      behind: 0,
      unpushedCommits: 0,
      hasHead: true,
      staged: [
        {
          path: "src/main/java/com/demo/SessionSearchFilter.java",
          workspaceRelPath: "demo-console/src/main/java/com/demo/SessionSearchFilter.java",
          status: "added",
          staged: true,
          additions: 194,
          deletions: 0,
          oldPath: null,
        },
      ],
      unstaged: [
        {
          path: "src/main/java/com/demo/DatabaseService.java",
          workspaceRelPath: "demo-console/src/main/java/com/demo/DatabaseService.java",
          status: "modified",
          staged: false,
          additions: 33,
          deletions: 1,
          oldPath: null,
        },
        {
          path: "src/test/resources/sample-fixtures/a.json",
          workspaceRelPath: "demo-console/src/test/resources/sample-fixtures/a.json",
          status: "untracked",
          staged: false,
          additions: 12,
          deletions: 0,
          oldPath: null,
        },
      ],
      totalChanged: 3,
      additions: 239,
      deletions: 1,
      error: null,
    };

    const snapshot: WorkspaceGitSnapshot = {
      cwd: "/demo",
      repos: [repo],
      totalChangedFiles: 3,
      totalAdditions: 239,
      totalDeletions: 1,
      scannedAtMs: 0,
    };

    const html = renderToStaticMarkup(
      createElement(FlatReviewFilesView, {
        cwd: "/demo",
        snapshot,
        refreshing: false,
        snapshotError: null,
        onRefresh: () => {},
        onJumpToFile: () => {},
        revealKey: null,
        revealSeq: 0,
        onSwitchToSession: () => {},
        sessionFileCount: 0,
      }),
    );

    // No legacy M/U/A status badges
    expect(html).not.toContain("change-badge");
    // Distinct status filename colors
    expect(html).toContain("git-file-added");
    expect(html).toContain("git-file-modified");
    expect(html).toContain("git-file-untracked");
    // Test file row background applied only to the test file (1 of 3)
    expect(html.match(/data-test-file="true"/g)).toHaveLength(1);
    expect(html).toContain("review-row-test");

    // GitDiffViewer header also uses file-type icon + status-colored filename instead of ChangeBadge
    const diffHeaderHtml = renderToStaticMarkup(
      createElement(GitDiffViewer, {
        cwd: "/demo",
        repo,
        file: repo.staged[0],
        isWide: true,
        onAfterMutate: () => {},
        tabId: "tab-1",
      }),
    );
    expect(diffHeaderHtml).not.toContain("change-badge");
    expect(diffHeaderHtml).toContain("git-file-added");
    expect(diffHeaderHtml).toContain("SessionSearchFilter.java");
  });
});
