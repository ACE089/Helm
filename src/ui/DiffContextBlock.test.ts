import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { GitDiffHunk, RepoSummary } from "../bridge/types";
import { computeDiffFingerprint, computeHunkFingerprints } from "../review/hunk-ops";
import { DiffContextBlock } from "./DiffContextBlock";
import { SplitDiffView, UnifiedDiffRows } from "./DiffRows";
import { GitDiffViewer } from "./GitDiffViewer";

const HUNK_1: GitDiffHunk = {
  header: "@@ -119,3 +119,3 @@ class Example",
  sectionHeading: "class Example",
  oldStart: 119,
  oldCount: 3,
  newStart: 119,
  newCount: 3,
  lines: [
    { type: "context", oldLine: 119, newLine: 119, text: "class Example {" },
    { type: "del", oldLine: 120, newLine: null, text: "  const a = 1;" },
    { type: "add", oldLine: null, newLine: 120, text: "  const a = 2;" },
    { type: "context", oldLine: 121, newLine: 121, text: "}" },
  ],
};

const HUNK_2: GitDiffHunk = {
  header: "@@ -123,3 +123,3 @@ same decl",
  sectionHeading: "same decl",
  oldStart: 123,
  oldCount: 3,
  newStart: 123,
  newCount: 3,
  lines: [
    { type: "context", oldLine: 123, newLine: 123, text: "function run() {" },
    { type: "del", oldLine: 124, newLine: null, text: "  return 1;" },
    { type: "add", oldLine: null, newLine: 124, text: "  return 2;" },
    { type: "context", oldLine: 125, newLine: 125, text: "}" },
  ],
};

describe("DiffContextBlock and GitDiffViewer polish", () => {
  it("renders accessible expandable collapsed strips without nested buttons", () => {
    const html = renderToStaticMarkup(
      createElement(DiffContextBlock, {
        hunk: HUNK_1,
        prevHunk: null,
        hunkIdx: 0,
        filePath: "src/Example.ts",
        sectionLabel: "class Example",
        attributions: [
          {
            turnKey: "sess#0",
            sessionKey: "sess",
            turnIndex: 0,
            userItemId: "u-0",
            promptPreview: "update value",
            startedAtMs: 0,
            confidence: "exact",
            matchedLines: 1,
          },
        ],
        onJumpToTurn: () => {},
        canExpand: true,
        gapState: { expanded: false, lines: [], loading: false, error: null },
        onExpand: () => {},
        onCollapse: () => {},
      }),
    );

    expect(html).toContain("<button");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("已折叠 118 行未改动代码");
    expect(html).toContain("class Example");
    expect(html).toContain("第 1 轮快照");
    // Ensure turn attribution button is a sibling, not nested inside the expand button.
    const buttonOpens = html.match(/<button\b/g)?.length ?? 0;
    const buttonCloses = html.match(/<\/button>/g)?.length ?? 0;
    expect(buttonOpens).toBe(2);
    expect(buttonCloses).toBe(2);
  });

  it("renders expanded syntax-highlighted unchanged lines in both unified and split modes", () => {
    const unifiedHtml = renderToStaticMarkup(
      createElement(DiffContextBlock, {
        hunk: HUNK_2,
        prevHunk: HUNK_1,
        hunkIdx: 1,
        filePath: "src/Example.ts",
        sectionLabel: "same decl",
        attributions: [],
        mode: "unified",
        gutterMode: "dual",
        onJumpToLine: () => {},
        canExpand: true,
        gapState: {
          expanded: true,
          lines: ["export const unchanged = 42;"],
          loading: false,
          error: null,
        },
        onExpand: () => {},
        onCollapse: () => {},
      }),
    );

    expect(unifiedHtml).toContain('aria-expanded="true"');
    expect(unifiedHtml).toContain("已展开 1 行未改动代码");
    expect(unifiedHtml).toContain("unchanged");
    expect(unifiedHtml).toContain("hljs-keyword");
    expect(unifiedHtml).toContain("122");
    expect(unifiedHtml).toContain("data-diff-context-lines");

    const splitHtml = renderToStaticMarkup(
      createElement(DiffContextBlock, {
        hunk: HUNK_2,
        prevHunk: HUNK_1,
        hunkIdx: 1,
        filePath: "src/Example.ts",
        sectionLabel: "same decl",
        attributions: [],
        mode: "split",
        wrap: true,
        canExpand: true,
        gapState: {
          expanded: true,
          lines: ["export const unchanged = 42;"],
          loading: false,
          error: null,
        },
        onExpand: () => {},
        onCollapse: () => {},
      }),
    );

    expect(splitHtml).toContain("grid-cols-2");
    expect(splitHtml).toContain("whitespace-pre-wrap");
    expect(splitHtml).toContain("unchanged");
  });

  it("shows partial remaining controls for large gaps and degrades gracefully when unavailable", () => {
    const bigHeader = { ...HUNK_1, oldStart: 301, newStart: 301 };
    const partialHtml = renderToStaticMarkup(
      createElement(DiffContextBlock, {
        hunk: bigHeader,
        prevHunk: null,
        hunkIdx: 0,
        filePath: "src/Example.ts",
        sectionLabel: "class Example",
        attributions: [],
        canExpand: true,
        gapState: {
          expanded: true,
          lines: Array.from({ length: 200 }, (_, i) => `const line${i} = ${i};`),
          loading: false,
          error: null,
        },
        onExpand: () => {},
        onCollapse: () => {},
      }),
    );

    expect(partialHtml).toContain("还有 100 行未改动代码，向上展开");
    expect(partialHtml).toContain("收起");

    const unavailableHtml = renderToStaticMarkup(
      createElement(DiffContextBlock, {
        hunk: HUNK_1,
        prevHunk: null,
        hunkIdx: 0,
        filePath: "src/Example.ts",
        sectionLabel: "class Example",
        attributions: [],
        canExpand: false,
        gapState: { expanded: false, lines: [], loading: false, error: null },
        onExpand: () => {},
        onCollapse: () => {},
      }),
    );

    expect(unavailableHtml).not.toContain("<button");
    expect(unavailableHtml).toContain("当前版本上下文不可用");
  });

  it("does not pollute hunk fingerprints or diff fingerprints", () => {
    const diff = {
      repoRelPath: ".",
      filePath: "src/Example.ts",
      workspaceRelPath: "src/Example.ts",
      staged: false,
      hunks: [HUNK_1, HUNK_2],
      additions: 2,
      deletions: 2,
      firstChangedLine: 120,
      isBinary: false,
      isTruncated: false,
      rawSnippet: "",
    };
    const diffWithMeta = {
      ...diff,
      oldBlobOid: "1111111111111111111111111111111111111111",
      oldPath: "src/Example.ts",
    };

    expect(computeHunkFingerprints(diff.hunks)).toEqual(computeHunkFingerprints(diffWithMeta.hunks));
    expect(computeDiffFingerprint(diff)).toEqual(computeDiffFingerprint(diffWithMeta));
  });

  it("renders responsive GitDiffViewer header with container queries and clean toolbar buttons", () => {
    const repo: RepoSummary = {
      relPath: "demo-app",
      absPath: "/demo/demo-app",
      name: "demo-app",
      branch: "main",
      upstream: null,
      detached: false,
      ahead: 0,
      behind: 0,
      unpushedCommits: 0,
      hasHead: true,
      staged: [],
      unstaged: [
        {
          path: "src/service/VeryLongExampleService.java",
          workspaceRelPath: "demo-app/src/service/VeryLongExampleService.java",
          status: "modified",
          staged: false,
          additions: 12,
          deletions: 3,
          oldPath: null,
        },
      ],
      totalChanged: 1,
      additions: 12,
      deletions: 3,
      error: null,
    };

    const html = renderToStaticMarkup(
      createElement(GitDiffViewer, {
        cwd: "/demo",
        repo,
        file: repo.unstaged[0],
        isWide: true,
        onAfterMutate: () => {},
        onClose: () => {},
        tabId: "tab-1",
      }),
    );

    expect(html).toContain("@container");
    expect(html).toContain("VeryLongExampleService.java");
    expect(html).toContain("Diff 视图模式");
    expect(html).toContain("自动换行");
    expect(html).toContain("复制 Diff");
    expect(html).toContain("关闭 Diff");
    // Single/loading diff hides the 1/1 hunk stepper so narrow toolbars stay on one row.
    expect(html).not.toContain("上一处改动");
    expect(html).not.toContain("下一处改动");
    // Filename group prioritizes truncation without overflowing narrow viewports.
    expect(html).toContain("overflow-hidden");
    expect(html).toContain("max-w-full");
  });

  it("keeps real hunk navigation attributes isolated from expanded context rows", () => {
    const hunkUnified = renderToStaticMarkup(
      createElement(UnifiedDiffRows, {
        lines: HUNK_1.lines,
        highlighted: null,
        wrap: false,
        navHunkIdx: 0,
      }),
    );
    expect(hunkUnified).toContain("data-diff-code-line");
    expect(hunkUnified).toContain('data-diff-hunk="0"');
    expect(hunkUnified).not.toContain("data-diff-context-lines");

    const ctxSplit = renderToStaticMarkup(
      createElement(SplitDiffView, {
        rows: [
          {
            left: { lineNum: 10, text: "const x = 1;", kind: "context" },
            right: { lineNum: 10, text: "const x = 1;", kind: "context" },
          },
        ],
        highlighted: null,
        wrap: false,
        isContext: true,
      }),
    );
    expect(ctxSplit).toContain("data-diff-context-lines");
    expect(ctxSplit).not.toContain("data-diff-code-line");
  });
});
