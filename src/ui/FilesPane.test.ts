import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "../bridge/mock";
import type { Bridge, GitBlameRange, GitFileStatus, WorkspaceFileContent, WorkspaceFileEntry } from "../bridge/types";
import { computeDirGitStatuses } from "../git/file-statuses";

const mockBridge = createMockBridge("default");

vi.mock("../bridge", () => ({
  bridge: new Proxy({} as Bridge, {
    get(_target, property) {
      return mockBridge[property as keyof Bridge];
    },
  }),
}));

vi.mock("../app-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../app-store")>();
  const useAppProxy = new Proxy(actual.useApp, {
    apply(target, thisArg, args) {
      const selector = args[0] as ((state: ReturnType<typeof actual.useApp.getState>) => unknown) | undefined;
      if (typeof selector === "function") return selector(actual.useApp.getState());
      return target.apply(thisArg, args as never);
    },
  });
  return { ...actual, useApp: useAppProxy };
});

import {
  FileTreePanel,
  FileViewerPanel,
  editFileDraft,
  finishFileSave,
  ancestorDirPaths,
  beginDirLoad,
  buildVisibleTreeNodes,
  clampContextMenuPosition,
  createDirLoadingTracker,
  defaultPreviewModeForReveal,
  finishDirLoad,
  formatFileSize,
  hasHiddenSegment,
  isMarkdownFile,
  isSameFileContent,
  isTestEntryPath,
  joinAbsoluteWorkspacePath,
  resetDirLoadingTracker,
  resolveFileTreeVisibility,
  resolveTreeScrollAction,
  sortSearchEntries,
  sortWorkspaceEntries,
  splitBreadcrumbs,
  splitCodeLines,
} from "./FilesPane";
import { MAIN_CHAT_TAB, registerFileViewerSnapshot, useApp } from "../app-store";
import { filterRestorableFileTabs } from "../persistence";
import { RightWorkbenchPane } from "./RightWorkbenchPane";
import {
  blameCellBackground,
  buildBlameLineMap,
  buildFileTabLabels,
  formatBlameDate,
} from "./file-blame";

function makeEntry(
  name: string,
  path: string,
  opts: Partial<WorkspaceFileEntry> = {},
): WorkspaceFileEntry {
  return {
    name,
    path,
    isDir: opts.isDir ?? false,
    size: opts.isDir ? null : (opts.size ?? 128),
    isHidden: opts.isHidden ?? name.startsWith("."),
  };
}

function noop() {
  // no-op test callback
}

describe("saving editor drafts", () => {
  it("retains edits and undo during a save using the new revision for the next write", () => {
    const raw = "original\r\n";
    const submitted = editFileDraft(undefined, raw, "v1", "first\n")!;
    expect(submitted).toMatchObject({ baseText: "original\n", eol: "\r\n" });
    const pending = { ...submitted, saving: true };
    for (const text of ["first and second\n", "original\n", ""]) {
      const changed = editFileDraft(pending, raw, "v1", text);
      const remaining = finishFileSave(changed, submitted.text, "v2");
      expect(remaining).toMatchObject({
        text, dirty: true, saving: false, baseStamp: "v2", baseText: "first\n", eol: "\r\n",
      });
      expect(editFileDraft(remaining, raw, "v2", "first\n")).toBeUndefined();
    }
    expect(finishFileSave(pending, submitted.text, "v2")).toBeUndefined();
    expect(finishFileSave(undefined, submitted.text, "v2")).toBeUndefined();
  });

  it("preserves explicit changes to the final newline", () => {
    expect(editFileDraft(undefined, "line\n", "v1", "line")?.dirty).toBe(true);
    expect(editFileDraft(undefined, "line", "v1", "line\n")?.dirty).toBe(true);
    expect(editFileDraft(undefined, "\n", "v1", "")?.dirty).toBe(true);
  });
});

describe("FilesPane pure helpers", () => {
  it("sorts directories before files and respects asc/desc name order", () => {
    const entries: WorkspaceFileEntry[] = [
      makeEntry("file10.ts", "file10.ts"),
      makeEntry("src", "src", { isDir: true }),
      makeEntry("file2.ts", "file2.ts"),
      makeEntry("docs", "docs", { isDir: true }),
      makeEntry(".env", ".env"),
    ];

    const asc = sortWorkspaceEntries(entries, "asc").map((e) => e.name);
    expect(asc).toEqual(["docs", "src", ".env", "file2.ts", "file10.ts"]);

    const desc = sortWorkspaceEntries(entries, "desc").map((e) => e.name);
    expect(desc).toEqual(["src", "docs", "file10.ts", "file2.ts", ".env"]);
  });

  it("sorts flat search entries with directories first and relative paths ordered", () => {
    const entries: WorkspaceFileEntry[] = [
      makeEntry("z.ts", "src/z.ts"),
      makeEntry("ui", "src/ui", { isDir: true }),
      makeEntry("a.ts", "app/a.ts"),
    ];

    expect(sortSearchEntries(entries, "asc").map((e) => e.path)).toEqual([
      "src/ui",
      "app/a.ts",
      "src/z.ts",
    ]);
    expect(sortSearchEntries(entries, "desc").map((e) => e.path)).toEqual([
      "src/ui",
      "src/z.ts",
      "app/a.ts",
    ]);
  });

  it("flattens expanded tree nodes with accurate depth, empty-folder hints, and cycle guard", () => {
    const dirEntries: Record<string, WorkspaceFileEntry[]> = {
      "": [
        makeEntry("src", "src", { isDir: true }),
        makeEntry("empty", "empty", { isDir: true }),
        makeEntry("collapsed", "collapsed", { isDir: true }),
        makeEntry("README.md", "README.md"),
      ],
      src: [
        makeEntry("ui", "src/ui", { isDir: true }),
        makeEntry("main.ts", "src/main.ts"),
      ],
      "src/ui": [makeEntry("FilesPane.tsx", "src/ui/FilesPane.tsx")],
      empty: [],
      collapsed: [makeEntry("secret.ts", "collapsed/secret.ts")],
    };

    const nodes = buildVisibleTreeNodes(
      dirEntries,
      { src: true, "src/ui": true, empty: true },
      { "src/ui": false },
      "asc",
    );

    expect(
      nodes.map((n) =>
        n.kind === "entry"
          ? `${"  ".repeat(n.depth)}${n.entry.path}${n.entry.isDir ? (n.isExpanded ? "/" : "+") : ""}`
          : `${"  ".repeat(n.depth)}(empty:${n.parentPath})`,
      ),
    ).toEqual([
      "collapsed+",
      "empty/",
      "  (empty:empty)",
      "src/",
      "  src/ui/",
      "    src/ui/FilesPane.tsx",
      "  src/main.ts",
      "README.md",
    ]);
  });

  it("computes ancestor paths, hidden segments, sizes, lines, markdown detection, and breadcrumbs", () => {
    expect(ancestorDirPaths("src/ui/FilesPane.tsx")).toEqual(["src", "src/ui"]);
    expect(ancestorDirPaths("README.md")).toEqual([]);
    expect(hasHiddenSegment(".claude/settings.json")).toBe(true);
    expect(hasHiddenSegment("src/.hidden/file.ts")).toBe(true);
    expect(hasHiddenSegment("src/ui/FilesPane.tsx")).toBe(false);

    expect(formatFileSize(0)).toBe("0 B");
    expect(formatFileSize(512)).toBe("512 B");
    expect(formatFileSize(1536)).toBe("1.5 KB");
    expect(formatFileSize(2048)).toBe("2 KB");
    expect(formatFileSize(1024 * 1024 * 2.5)).toBe("2.5 MB");

    expect(splitCodeLines("")).toEqual([]);
    expect(splitCodeLines("line1\r\nline2\n")).toEqual(["line1", "line2"]);
    expect(splitCodeLines("\n")).toEqual([""]);

    expect(isMarkdownFile({ name: "README.md", path: "README.md", language: null })).toBe(true);
    expect(isMarkdownFile({ name: "guide.mdx", path: "docs/guide.mdx", language: null })).toBe(true);
    expect(isMarkdownFile({ name: "notes.txt", path: "notes.txt", language: "markdown" })).toBe(true);
    expect(isMarkdownFile({ name: "app.ts", path: "app.ts", language: "typescript" })).toBe(false);

    expect(splitBreadcrumbs("src/ui/FilesPane.tsx")).toEqual({
      dirs: ["src", "ui"],
      fileName: "FilesPane.tsx",
    });
    expect(splitBreadcrumbs("package.json")).toEqual({
      dirs: [],
      fileName: "package.json",
    });

    expect(joinAbsoluteWorkspacePath("/Users/demo/project/", "src/assets/sample-skill.zip")).toBe(
      "/Users/demo/project/src/assets/sample-skill.zip",
    );
    expect(joinAbsoluteWorkspacePath("/", "etc/hosts")).toBe("/etc/hosts");
    expect(joinAbsoluteWorkspacePath("/Users/demo/project", "")).toBe("/Users/demo/project");

    expect(clampContextMenuPosition(1200, 760, 176, 140, 1280, 800)).toEqual({
      left: 1096,
      top: 652,
    });
    expect(clampContextMenuPosition(2, 4, 176, 140, 1280, 800)).toEqual({
      left: 8,
      top: 8,
    });

    const sampleFile: WorkspaceFileContent = {
      path: "a.sql",
      name: "a.sql",
      size: 10,
      isBinary: false,
      isImage: false,
      truncated: false,
      content: "select 1;",
      mediaType: null,
      imageData: null,
      language: "sql",
      stamp: "f:1.0:10:1",
    };
    expect(isSameFileContent(sampleFile, { ...sampleFile })).toBe(true);
    expect(isSameFileContent(sampleFile, { ...sampleFile, stamp: "f:2.0:10:1" })).toBe(false);
    expect(isSameFileContent(sampleFile, { ...sampleFile, content: "select 2;" })).toBe(false);

    expect(isTestEntryPath("src/test", true)).toBe(true);
    expect(isTestEntryPath("src/test/java", true)).toBe(true);
    expect(isTestEntryPath("repo-a/src/test/", true)).toBe(true);
    expect(isTestEntryPath("__tests__", true)).toBe(true);
    expect(isTestEntryPath("src/test/SampleTest.java", false)).toBe(true);
    expect(isTestEntryPath("src/foo.test.ts", false)).toBe(true);
    expect(isTestEntryPath("services/repo-b/FooTest.java", false)).toBe(true);
    expect(isTestEntryPath("src/main", true)).toBe(false);
    expect(isTestEntryPath("src/main/App.tsx", false)).toBe(false);
    expect(isTestEntryPath("", true)).toBe(false);
  });
});

describe("FileTreePanel rendering", () => {
  const baseProps = {
    cwd: "/Users/demo/project",
    isWide: true,
    treeWidth: 260,
    sortOrder: "asc" as const,
    showHidden: false,
    searchQuery: "",
    isSearching: false,
    searchLoading: false,
    searchError: null,
    searchResults: [] as WorkspaceFileEntry[],
    rootLoading: false,
    treeError: null,
    nodes: buildVisibleTreeNodes(
      {
        "": [
          makeEntry(".claude", ".claude", { isDir: true, isHidden: true }),
          makeEntry("src", "src", { isDir: true }),
          makeEntry("README.md", "README.md"),
        ],
        src: [makeEntry("index.ts", "src/index.ts")],
      },
      { src: true },
      {},
      "asc",
    ),
    expandedCount: 1,
    selectedPath: "src/index.ts",
    refreshing: false,
    onToggleSort: noop,
    onToggleHidden: noop,
    onCollapseAll: noop,
    onRefresh: noop,
    onSearchChange: noop,
    onSearchClear: noop,
    onCompositionStart: noop,
    onCompositionEnd: noop,
    onSelectEntry: noop,
  };

  it("renders workspace prompt when cwd is empty", () => {
    const html = renderToStaticMarkup(
      createElement(FileTreePanel, { ...baseProps, cwd: "", nodes: [] }),
    );
    expect(html).toContain("请先选择工作区文件夹");
  });

  it("renders directory tree, selected highlight, hidden files, and borderless toolbar icon buttons", () => {
    const html = renderToStaticMarkup(
      createElement(FileTreePanel, { ...baseProps, showHidden: true }),
    );

    expect(html).toContain("名称");
    expect(html).toContain("搜索文件");
    expect(html).toContain(".claude");
    expect(html).toContain("src");
    expect(html).toContain("index.ts");
    expect(html).toContain("README.md");
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain('aria-expanded="true"');

    // Icon-only toolbar buttons must be borderless and must not use bg-surface-2 at rest.
    const toolbarMatch = html.match(/aria-label="切换文件排序"[\s\S]*?aria-label="刷新"[^>]*>/);
    expect(toolbarMatch).not.toBeNull();
    expect(toolbarMatch![0]).not.toContain("border-line");
    expect(toolbarMatch![0]).not.toContain("bg-surface-2");
  });

  it("renders search results and empty search feedback", () => {
    const withResults = renderToStaticMarkup(
      createElement(FileTreePanel, {
        ...baseProps,
        searchQuery: "FilesPane",
        isSearching: true,
        searchResults: [makeEntry("FilesPane.tsx", "src/ui/FilesPane.tsx", { size: 2048 })],
      }),
    );
    expect(withResults).toContain("FilesPane.tsx");
    expect(withResults).toContain("src/ui");
    expect(withResults).toContain("2 KB");

    const emptyResults = renderToStaticMarkup(
      createElement(FileTreePanel, {
        ...baseProps,
        searchQuery: "missing",
        isSearching: true,
        searchResults: [],
      }),
    );
    expect(emptyResults).toContain("未找到匹配的文件");
  });

  it("renders IDEA-style Git status colors, directory dots, and test-scope tint for single-repo and multi-repo trees", () => {
    const dirEntries: Record<string, WorkspaceFileEntry[]> = {
      "": [
        makeEntry("repo-a", "repo-a", { isDir: true }),
        makeEntry("services", "services", { isDir: true }),
        makeEntry("src", "src", { isDir: true }),
      ],
      src: [
        makeEntry("main", "src/main", { isDir: true }),
        makeEntry("test", "src/test", { isDir: true }),
        makeEntry("added.ts", "src/added.ts"),
        makeEntry("modified.ts", "src/modified.ts"),
        makeEntry("untracked.ts", "src/untracked.ts"),
        makeEntry("renamed.ts", "src/renamed.ts"),
        makeEntry("conflicted.ts", "src/conflicted.ts"),
        makeEntry("foo.test.ts", "src/foo.test.ts"),
      ],
      "src/main": [makeEntry("App.tsx", "src/main/App.tsx")],
      "src/test": [makeEntry("SampleTest.java", "src/test/SampleTest.java")],
      "repo-a": [makeEntry("src", "repo-a/src", { isDir: true })],
      "repo-a/src": [makeEntry("App.tsx", "repo-a/src/App.tsx")],
      services: [makeEntry("repo-b", "services/repo-b", { isDir: true })],
      "services/repo-b": [makeEntry("Foo.java", "services/repo-b/Foo.java")],
    };

    const expanded = {
      src: true,
      "src/main": true,
      "src/test": true,
      "repo-a": true,
      "repo-a/src": true,
      services: true,
      "services/repo-b": true,
    };

    const gitFileStatuses: Record<string, GitFileStatus> = {
      "src/added.ts": "added",
      "src/modified.ts": "modified",
      "src/untracked.ts": "untracked",
      "src/renamed.ts": "renamed",
      "src/conflicted.ts": "conflicted",
      "src/main/App.tsx": "modified",
      "src/test/SampleTest.java": "untracked",
      "repo-a/src/App.tsx": "added",
      "services/repo-b/Foo.java": "modified",
    };
    const gitDirStatuses = computeDirGitStatuses(gitFileStatuses);

    const html = renderToStaticMarkup(
      createElement(FileTreePanel, {
        ...baseProps,
        nodes: buildVisibleTreeNodes(dirEntries, expanded, {}, "asc"),
        selectedPath: "src/modified.ts",
        gitFileStatuses,
        gitDirStatuses,
      }),
    );

    // File Git status classes on filename spans (single-repo & multi-repo)
    expect(html).toMatch(/data-tree-path="src\/added\.ts"[\s\S]*?git-file-added[^>]*>added\.ts<\/span>/);
    expect(html).toMatch(/data-tree-path="src\/modified\.ts"[\s\S]*?git-file-modified[^>]*>modified\.ts<\/span>/);
    expect(html).toMatch(/data-tree-path="src\/untracked\.ts"[\s\S]*?git-file-untracked[^>]*>untracked\.ts<\/span>/);
    expect(html).toMatch(/data-tree-path="src\/renamed\.ts"[\s\S]*?git-file-renamed[^>]*>renamed\.ts<\/span>/);
    expect(html).toMatch(/data-tree-path="src\/conflicted\.ts"[\s\S]*?git-file-conflicted[^>]*>conflicted\.ts<\/span>/);
    expect(html).toMatch(/data-tree-path="repo-a\/src\/App\.tsx"[\s\S]*?git-file-added[^>]*>App\.tsx<\/span>/);
    expect(html).toMatch(/data-tree-path="services\/repo-b\/Foo\.java"[\s\S]*?git-file-modified[^>]*>Foo\.java<\/span>/);

    // Directory status dots with neutral folder names
    expect(html).toMatch(/data-tree-path="src\/main"[\s\S]*?git-dir-dot-modified/);
    expect(html).toMatch(/data-tree-path="repo-a\/src"[\s\S]*?git-dir-dot-added/);
    expect(html).toMatch(/data-tree-path="src\/test"[\s\S]*?git-dir-dot-untracked/);
    expect(html).toMatch(/data-tree-path="services\/repo-b"[\s\S]*?git-dir-dot-modified/);
    expect(html).not.toMatch(/git-file-[a-z]+[^>]*>main<\/span>/);
    expect(html).not.toMatch(/git-file-[a-z]+[^>]*>repo-a<\/span>/);

    // Test-scope tint on test folders and test files, but not on normal source rows
    const testDirRow = html.match(/<button[^>]*data-tree-path="src\/test"[^>]*>/)?.[0] ?? "";
    const testFileRow = html.match(/<button[^>]*data-tree-path="src\/test\/SampleTest\.java"[^>]*>/)?.[0] ?? "";
    const unitTestRow = html.match(/<button[^>]*data-tree-path="src\/foo\.test\.ts"[^>]*>/)?.[0] ?? "";
    const mainDirRow = html.match(/<button[^>]*data-tree-path="src\/main"[^>]*>/)?.[0] ?? "";
    expect(testDirRow).toContain("file-tree-row-test");
    expect(testFileRow).toContain("file-tree-row-test");
    expect(unitTestRow).toContain("file-tree-row-test");
    expect(mainDirRow).not.toContain("file-tree-row-test");
  });

  it("applies Git status colors and test-scope tint in search results", () => {
    const gitFileStatuses: Record<string, GitFileStatus> = {
      "src/test/SampleTest.java": "added",
      "repo-a/src/App.tsx": "modified",
    };
    const gitDirStatuses = computeDirGitStatuses(gitFileStatuses);

    const html = renderToStaticMarkup(
      createElement(FileTreePanel, {
        ...baseProps,
        searchQuery: "a",
        isSearching: true,
        gitFileStatuses,
        gitDirStatuses,
        searchResults: [
          makeEntry("SampleTest.java", "src/test/SampleTest.java", { size: 512 }),
          makeEntry("App.tsx", "repo-a/src/App.tsx", { size: 1024 }),
          makeEntry("test", "src/test", { isDir: true }),
        ],
      }),
    );

    expect(html).toContain("git-file-added");
    expect(html).toContain("git-file-modified");
    expect(html).toContain("git-dir-dot-added");
    expect(html).toContain("file-tree-row-test");
  });

  it("virtualizes large file trees to the initial SSR slice instead of mounting every node", () => {
    const entries: WorkspaceFileEntry[] = Array.from({ length: 300 }, (_, i) =>
      makeEntry(`file-${String(i).padStart(3, "0")}.ts`, `file-${String(i).padStart(3, "0")}.ts`),
    );
    const nodes = buildVisibleTreeNodes({ "": entries }, {}, {}, "asc");

    const html = renderToStaticMarkup(
      createElement(FileTreePanel, {
        ...baseProps,
        nodes,
        selectedPath: null,
      }),
    );

    const renderedCount = (html.match(/role="treeitem"/g) ?? []).length;
    expect(renderedCount).toBe(120);
    expect(html).toContain('data-tree-path="file-000.ts"');
    expect(html).toContain('data-tree-path="file-119.ts"');
    expect(html).not.toContain('data-tree-path="file-299.ts"');
  });
});

describe("FileViewerPanel rendering", () => {
  const baseViewerProps = {
    selectedPath: null as string | null,
    fileContent: null as WorkspaceFileContent | null,
    loading: false,
    error: null as string | null,
    wrapLines: false,
    markdownPreview: false,
    copiedPath: false,
    onToggleWrap: noop,
    onToggleMarkdownPreview: noop,
    onCopyPath: noop,
  };

  it("renders empty placeholder when no file is selected", () => {
    const html = renderToStaticMarkup(createElement(FileViewerPanel, baseViewerProps));
    expect(html).toContain("双击左侧文件打开标签页");
  });

  it("renders IDEA-style Git blame gutter aligned with line numbers in normal and wrap modes", () => {
    const content: WorkspaceFileContent = {
      path: "src/ui/demo.ts",
      name: "demo.ts",
      size: 64,
      isBinary: false,
      isImage: false,
      truncated: false,
      content: "const a = 1;\nconst b = 2;\nconst c = 3;\n",
      mediaType: null,
      imageData: null,
      language: "typescript",
    };
    const ranges: GitBlameRange[] = [
      {
        startLine: 1,
        lineCount: 1,
        author: "alex",
        authorTime: Math.floor(new Date(2022, 8, 9, 12, 0).getTime() / 1000),
        hash: "1111111111111111111111111111111111111111",
        summary: "initial commit",
      },
      {
        startLine: 2,
        lineCount: 1,
        author: "chen",
        authorTime: Math.floor(new Date(2026, 9, 26, 12, 0).getTime() / 1000),
        hash: "2222222222222222222222222222222222222222",
        summary: "update line 2",
      },
      {
        startLine: 3,
        lineCount: 1,
        author: "",
        authorTime: 0,
        hash: "",
        summary: "",
      },
    ];

    for (const wrapLines of [false, true]) {
      const html = renderToStaticMarkup(
        createElement(FileViewerPanel, {
          ...baseViewerProps,
          selectedPath: content.path,
          fileContent: content,
          wrapLines,
          blameOpen: true,
          blameRanges: ranges,
          canBlame: true,
        }),
      );
      expect(html).toContain("2022/9/9");
      expect(html).toContain("alex");
      expect(html).toContain("2026/10/26");
      expect(html).toContain("chen");
      expect(html).toContain("未提交");
      expect(html).toContain('data-blame-line="1"');
      expect(html).toContain('data-blame-line="3"');
    }
  });

  it("renders line-numbered code, breadcrumbs, metadata, and truncated warning", () => {
    const content: WorkspaceFileContent = {
      path: "src/ui/demo.ts",
      name: "demo.ts",
      size: 600_000,
      isBinary: false,
      isImage: false,
      truncated: true,
      content: "const alpha = 1;\nconst beta = 2;\n",
      mediaType: null,
      imageData: null,
      language: "typescript",
    };

    const html = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        ...baseViewerProps,
        selectedPath: content.path,
        fileContent: content,
      }),
    );

    expect(html).toContain("src / ui");
    expect(html).toContain("demo.ts");
    expect(html).toContain("typescript");
    expect(html).toContain("hljs-keyword");
    expect(html).toContain("hljs-number");
    expect(html).toContain("code-viewer-pre");
    expect(html).toContain('data-line-number="1"');
    expect(html).toContain('data-code-line="1"');
    const plainText = html.replace(/<[^>]+>/g, "");
    expect(plainText).toContain("const alpha = 1;");
    expect(plainText).toContain("const beta = 2;");
    expect(html).toContain("仅展示前段内容");
    expect(html).toContain('aria-label="复制路径"');

    const wrappedHtml = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        ...baseViewerProps,
        selectedPath: content.path,
        fileContent: content,
        wrapLines: true,
      }),
    );
    expect(wrappedHtml).toContain("whitespace-pre-wrap");
    expect(wrappedHtml).not.toContain("code-viewer-pre");
  });

  it("renders markdown toggle and rich markdown preview", () => {
    const md: WorkspaceFileContent = {
      path: "README.md",
      name: "README.md",
      size: 256,
      isBinary: false,
      isImage: false,
      truncated: false,
      content: "# Helm Explorer\n\nHello **world**",
      mediaType: null,
      imageData: null,
      language: "markdown",
    };

    const html = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        ...baseViewerProps,
        selectedPath: md.path,
        fileContent: md,
        markdownPreview: true,
      }),
    );

    expect(html).toContain("源码");
    expect(html).toContain("预览");
    expect(html).toContain("<h1>Helm Explorer</h1>");
    expect(html).toContain("<strong>world</strong>");
  });

  it("renders raster image preview and binary/oversized/error notices", () => {
    const imageHtml = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        ...baseViewerProps,
        selectedPath: "assets/logo.png",
        fileContent: {
          path: "assets/logo.png",
          name: "logo.png",
          size: 4096,
          isBinary: false,
          isImage: true,
          truncated: false,
          content: null,
          mediaType: "image/png",
          imageData: "AQID",
          language: null,
        },
      }),
    );
    expect(imageHtml).toContain("data:image/png;base64,AQID");
    expect(imageHtml).toContain('alt="logo.png"');

    const binaryHtml = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        ...baseViewerProps,
        selectedPath: "bin/app",
        fileContent: {
          path: "bin/app",
          name: "app",
          size: 12000,
          isBinary: true,
          isImage: false,
          truncated: false,
          content: null,
          mediaType: null,
          imageData: null,
          language: null,
        },
      }),
    );
    expect(binaryHtml).toContain("二进制文件，不支持文本预览");

    const errorHtml = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        ...baseViewerProps,
        selectedPath: "missing.ts",
        error: "ENOENT",
        onRetry: noop,
      }),
    );
    expect(errorHtml).toContain("读取文件失败：ENOENT");
    expect(errorHtml).toContain("重试");
  });

  it("renders Git status color on the viewer header filename when fileGitStatus is provided", () => {
    const content: WorkspaceFileContent = {
      path: "repo-a/src/OrderService.java",
      name: "OrderService.java",
      size: 64,
      isBinary: false,
      isImage: false,
      truncated: false,
      content: "class OrderService {}\n",
      mediaType: null,
      imageData: null,
      language: "java",
    };

    const modifiedHtml = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        ...baseViewerProps,
        selectedPath: content.path,
        fileContent: content,
        fileGitStatus: "modified",
      }),
    );
    expect(modifiedHtml).toMatch(/git-file-modified[^>]*>OrderService\.java<\/span>/);

    const addedHtml = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        ...baseViewerProps,
        selectedPath: content.path,
        fileContent: content,
        fileGitStatus: "added",
      }),
    );
    expect(addedHtml).toMatch(/git-file-added[^>]*>OrderService\.java<\/span>/);

    const untrackedHtml = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        ...baseViewerProps,
        selectedPath: content.path,
        fileContent: content,
        fileGitStatus: "untracked",
      }),
    );
    expect(untrackedHtml).toMatch(/git-file-untracked[^>]*>OrderService\.java<\/span>/);
  });

  it("skips syntax highlighting while the file viewer is hidden", () => {
    const file: WorkspaceFileContent = {
      path: "src/demo.ts", name: "demo.ts", size: 22,
      content: "export const value = 1;", language: "typescript",
      isBinary: false, isImage: false, truncated: false, mediaType: null, imageData: null,
    };
    const hiddenHtml = renderToStaticMarkup(createElement(FileViewerPanel, {
      ...baseViewerProps, selectedPath: file.path, fileContent: file, active: false,
    }));
    expect(hiddenHtml).toContain("export const value = 1;");
    expect(hiddenHtml).not.toContain("hljs-keyword");
    const visibleHtml = renderToStaticMarkup(createElement(FileViewerPanel, {
      ...baseViewerProps, selectedPath: file.path, fileContent: file, active: true,
    }));
    expect(visibleHtml).toContain("hljs-keyword");
  });

  it("virtualizes large unwrapped code files while rendering small files completely and chunking large wrapped files", () => {
    const largeLines = Array.from(
      { length: 1000 },
      (_, i) => `const value${i + 1} = ${i + 1};`,
    );
    const largeFile: WorkspaceFileContent = {
      path: "src/large.ts",
      name: "large.ts",
      size: largeLines.join("\n").length,
      isBinary: false,
      isImage: false,
      truncated: false,
      content: `${largeLines.join("\n")}\n`,
      mediaType: null,
      imageData: null,
      language: "typescript",
    };

    const largeHtml = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        ...baseViewerProps,
        selectedPath: largeFile.path,
        fileContent: largeFile,
        wrapLines: false,
      }),
    );
    const largeRenderedLines = (largeHtml.match(/data-code-line="/g) ?? []).length;
    expect(largeRenderedLines).toBe(120);
    expect(largeHtml).toContain('data-code-line="1"');
    expect(largeHtml).toContain('data-code-line="120"');
    expect(largeHtml).not.toContain('data-code-line="500"');
    expect(largeHtml).not.toContain('data-code-line="1000"');
    expect(largeHtml).toContain("hljs-keyword");

    const largeWrappedHtml = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        ...baseViewerProps,
        selectedPath: largeFile.path,
        fileContent: largeFile,
        wrapLines: true,
      }),
    );
    expect(largeWrappedHtml).toContain("code-wrap-chunk");

    const smallLines = Array.from({ length: 50 }, (_, i) => `const item${i + 1} = ${i + 1};`);
    const smallFile: WorkspaceFileContent = {
      path: "src/small.ts",
      name: "small.ts",
      size: smallLines.join("\n").length,
      isBinary: false,
      isImage: false,
      truncated: false,
      content: `${smallLines.join("\n")}\n`,
      mediaType: null,
      imageData: null,
      language: "typescript",
    };

    const smallHtml = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        ...baseViewerProps,
        selectedPath: smallFile.path,
        fileContent: smallFile,
        wrapLines: false,
      }),
    );
    expect((smallHtml.match(/data-code-line="/g) ?? []).length).toBe(50);
    expect(smallHtml).toContain('data-code-line="50"');
  });
});

describe("RightWorkbenchPane and app-store tab integration", () => {
  beforeAll(() => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    vi.stubGlobal("window", { location: { search: "" }, matchMedia: () => ({ matches: false }) });
    vi.stubGlobal("document", { visibilityState: "hidden", documentElement: { dataset: {} } });
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it("keeps independent terminal tabs across panel collapse and chat switches", () => {
    useApp.setState({ tabs: {}, sideChats: {}, rightPanels: {}, activeTabId: null });
    const app = useApp.getState();
    app.newChat("/Users/demo/workspace");
    const id = useApp.getState().activeTabId!;
    const panel = () => useApp.getState().rightPanels[id];
    app.toggleRightPanel(id);
    const tab = useApp.getState().tabs[id];
    const html = renderToStaticMarkup(createElement(RightWorkbenchPane, { tab }));
    expect(html).toContain(">终端<");
    app.chooseLauncherEntry("terminal", id, panel().activeId);
    const first = panel().activeId;
    expect(panel().tabs).toEqual([{ id: first, kind: "terminal", title: "终端" }]);
    app.openRightLauncher(id);
    app.chooseLauncherEntry("terminal", id);
    const second = panel().activeId;
    expect(second).not.toBe(first);
    app.toggleRightPanel(id);
    app.newChat("/Users/demo/other");
    expect(useApp.getState().activeTabId).not.toBe(id);
    app.selectTab(id);
    app.toggleRightPanel(id);
    expect(panel().tabs.map((t) => t.id)).toEqual([first, second]);
    expect(panel().activeId).toBe(second);
    app.closeRightTab(second, id);
    expect(panel().activeId).toBe(first);
    app.closeRightTab(first, id);
    expect(panel().open).toBe(false);
  });

  it("opens, reuses, and renders the 查看文件 launcher entry and files tab", () => {
    useApp.setState({ tabs: {}, sideChats: {}, rightPanels: {}, activeTabId: null });
    useApp.getState().newChat("/Users/demo/workspace");
    const tabId = useApp.getState().activeTabId!;

    // Open launcher via toggleRightPanel
    useApp.getState().toggleRightPanel(tabId);
    const tab = useApp.getState().tabs[tabId];

    const launcherHtml = renderToStaticMarkup(createElement(RightWorkbenchPane, { tab }));
    expect(launcherHtml).toContain("搜索工作区文件…");
    expect(launcherHtml).toContain("Git");
    expect(launcherHtml).toContain("查看文件");
    expect(launcherHtml).toContain("浏览工作区目录树、搜索并预览文件内容");

    // Choose "files" from launcher -> replaces launcher with singleton files tab
    const launcherId = useApp.getState().rightPanels[tabId].activeId;
    useApp.getState().chooseLauncherEntry("files", tabId, launcherId);
    const afterChoose = useApp.getState().rightPanels[tabId];
    expect(afterChoose.tabs).toHaveLength(1);
    expect(afterChoose.tabs[0].kind).toBe("files");
    expect(afterChoose.tabs[0].title).toBe("查看文件");
    expect(afterChoose.activeId).toBe(afterChoose.tabs[0].id);

    // Open another launcher and pick "files" again -> reuses the singleton files tab
    useApp.getState().openRightLauncher(tabId);
    expect(useApp.getState().rightPanels[tabId].tabs).toHaveLength(2);
    useApp.getState().chooseLauncherEntry("files", tabId);
    const afterReopen = useApp.getState().rightPanels[tabId];
    expect(afterReopen.tabs).toHaveLength(1);
    expect(afterReopen.tabs[0].kind).toBe("files");
    expect(afterReopen.activeId).toBe(afterChoose.tabs[0].id);

    // Also test openFilesTab when launcher isn't open
    for (const filesTab of [...afterReopen.tabs]) {
      useApp.getState().closeRightTab(filesTab.id, tabId);
    }
    expect(useApp.getState().rightPanels[tabId].tabs).toHaveLength(0);
    useApp.getState().openFilesTab(tabId);
    const afterDirectOpen = useApp.getState().rightPanels[tabId];
    expect(afterDirectOpen.open).toBe(true);
    expect(afterDirectOpen.tabs).toHaveLength(1);
    expect(afterDirectOpen.tabs[0].kind).toBe("files");

    // Render active files tab inside RightWorkbenchPane
    const filesHtml = renderToStaticMarkup(createElement(RightWorkbenchPane, { tab }));
    expect(filesHtml).toContain("文件");
    expect(filesHtml).toContain("搜索文件");
    expect(filesHtml).toContain("名称");
  });

  it("opens right workbench files tab and queues reveal request via openFileInWorkbench", async () => {
    useApp.setState({ tabs: {}, sideChats: {}, rightPanels: {}, activeTabId: null });
    useApp.getState().newChat("/Users/demo/workspace");
    const tabId = useApp.getState().activeTabId!;

    const ok = await useApp.getState().openFileInWorkbench("src/App.tsx:12-15", { tabId });
    expect(ok).toBe(true);

    const panel = useApp.getState().rightPanels[tabId];
    expect(panel.open).toBe(true);
    expect(panel.fullscreenMainActive).toBe(false);
    expect(panel.tabs.some((t) => t.kind === "files")).toBe(true);
    const activeFilesTab = panel.tabs.find((t) => t.id === panel.activeId);
    expect(activeFilesTab?.kind).toBe("files");
    expect(activeFilesTab?.fileRevealRequest?.path).toBe("src/App.tsx");
    expect(activeFilesTab?.fileRevealRequest?.line).toBe(12);
    expect(activeFilesTab?.fileRevealRequest?.endLine).toBe(15);
  });

  it("replaces or closes the launcher tab when opening a file from launcher search", async () => {
    useApp.setState({ tabs: {}, sideChats: {}, rightPanels: {}, activeTabId: null });
    useApp.getState().newChat("/Users/demo/workspace");
    const tabId = useApp.getState().activeTabId!;

    // Case 1: review + launcher -> opening a file replaces launcher in-place with files
    useApp.getState().openReviewTab(tabId);
    useApp.getState().openRightLauncher(tabId);
    let panel = useApp.getState().rightPanels[tabId];
    expect(panel.tabs.map((t) => t.kind)).toEqual(["review", "launcher"]);
    const firstLauncherId = panel.activeId;

    const openedFromSecond = await useApp.getState().openFileInWorkbench("src/App.tsx", {
      tabId,
      knownRelative: true,
      launcherTabId: firstLauncherId,
      line: 25,
    });
    expect(openedFromSecond).toBe(true);
    panel = useApp.getState().rightPanels[tabId];
    expect(panel.tabs.map((t) => t.kind)).toEqual(["review", "files"]);
    const filesTab = panel.tabs[1];
    expect(panel.activeId).toBe(filesTab.id);
    expect(filesTab.fileRevealRequest?.path).toBe("src/App.tsx");
    expect(filesTab.fileRevealRequest?.line).toBe(25);

    // Case 2: review + files + launcher -> opening another file reuses files and removes launcher
    useApp.getState().openRightLauncher(tabId);
    panel = useApp.getState().rightPanels[tabId];
    expect(panel.tabs.map((t) => t.kind)).toEqual(["review", "files", "launcher"]);
    const secondLauncherId = panel.activeId;

    const openedExisting = await useApp.getState().openFileInWorkbench("package.json", {
      tabId,
      knownRelative: true,
      launcherTabId: secondLauncherId,
    });
    expect(openedExisting).toBe(true);
    panel = useApp.getState().rightPanels[tabId];
    expect(panel.tabs.map((t) => t.kind)).toEqual(["review", "files"]);
    expect(panel.activeId).toBe(filesTab.id);
    expect(panel.tabs[1].fileRevealRequest?.path).toBe("package.json");
    expect(panel.tabs[1].fileTabs?.map((f) => f.path)).toEqual(["src/App.tsx", "package.json"]);
  });

  it("manages parallel secondary file tabs (open, switch with scroll restore, reorder, close) under one files tab", async () => {
    useApp.setState({ tabs: {}, sideChats: {}, rightPanels: {}, activeTabId: null });
    useApp.getState().newChat("/Users/demo/workspace");
    const tabId = useApp.getState().activeTabId!;

    expect(
      await useApp.getState().openFileInWorkbench("src/App.tsx", {
        tabId,
        knownRelative: true,
        fromTree: true,
      }),
    ).toBe(true);
    let panel = useApp.getState().rightPanels[tabId];
    const filesTabId = panel.activeId;
    expect(panel.tabs).toHaveLength(1);
    expect(panel.tabs[0].fileTabs?.map((f) => f.path)).toEqual(["src/App.tsx"]);

    let liveScroll = 420;
    const unreg = registerFileViewerSnapshot(filesTabId, () => ({
      path: useApp.getState().rightPanels[tabId].tabs[0].fileRevealRequest?.path ?? "src/App.tsx",
      scrollTop: liveScroll,
    }));

    expect(
      await useApp.getState().openFileInWorkbench("src/index.ts", {
        tabId,
        rightTabId: filesTabId,
        knownRelative: true,
        fromTree: true,
      }),
    ).toBe(true);
    liveScroll = 180;
    expect(
      await useApp.getState().openFileInWorkbench("package.json", {
        tabId,
        rightTabId: filesTabId,
        knownRelative: true,
        fromTree: true,
      }),
    ).toBe(true);

    panel = useApp.getState().rightPanels[tabId];
    expect(panel.tabs).toHaveLength(1);
    expect(panel.tabs[0].fileTabs?.map((f) => f.path)).toEqual([
      "src/App.tsx",
      "src/index.ts",
      "package.json",
    ]);

    // Switching back to src/App.tsx restores its captured scrollTop
    useApp.getState().selectFileTab(tabId, "src/App.tsx");
    panel = useApp.getState().rightPanels[tabId];
    expect(panel.tabs[0].fileRevealRequest).toMatchObject({
      path: "src/App.tsx",
      fromHistory: true,
      fromTree: true,
      restoreScrollTop: 420,
    });

    // Reorder secondary file tabs
    useApp.getState().moveFileTab(tabId, "package.json", "src/App.tsx");
    expect(useApp.getState().rightPanels[tabId].tabs[0].fileTabs?.map((f) => f.path)).toEqual([
      "package.json",
      "src/App.tsx",
      "src/index.ts",
    ]);

    // Closing the active tab switches to its neighbor; closing all clears fileRevealRequest
    useApp.getState().closeFileTab(tabId, "src/App.tsx");
    panel = useApp.getState().rightPanels[tabId];
    expect(panel.tabs[0].fileTabs?.map((f) => f.path)).toEqual(["package.json", "src/index.ts"]);
    expect(panel.tabs[0].fileRevealRequest?.path).toBe("src/index.ts");

    useApp.getState().closeFileTab(tabId, "src/index.ts");
    useApp.getState().closeFileTab(tabId, "package.json");
    panel = useApp.getState().rightPanels[tabId];
    expect(panel.tabs[0].fileTabs).toEqual([]);
    expect(panel.tabs[0].fileRevealRequest).toBeNull();
    unreg();
  });

  it.each([false, true])("reorders only top-level workbench tabs (fullscreen: %s)", (fullscreen) => {
    useApp.setState({ tabs: {}, sideChats: {}, rightPanels: {}, activeTabId: null });
    useApp.getState().newChat("/path/to/workspace");
    const tabId = useApp.getState().activeTabId!;

    useApp.getState().openFilesTab(tabId);
    useApp.getState().chooseLauncherEntry("review", tabId);
    useApp.getState().chooseLauncherEntry("terminal", tabId);
    useApp.getState().setRightPanelFullscreen(fullscreen, tabId);

    const panel = useApp.getState().rightPanels[tabId];
    const beforeIds = panel.tabs.map((t) => t.id);
    expect(beforeIds).toHaveLength(3);

    useApp.getState().moveRightTab(tabId, MAIN_CHAT_TAB, beforeIds[0]);
    useApp.getState().moveRightTab(tabId, beforeIds[2], MAIN_CHAT_TAB);
    expect(useApp.getState().rightPanels[tabId]).toBe(panel);

    useApp.getState().moveRightTab(tabId, beforeIds[2], beforeIds[0]);
    expect(useApp.getState().rightPanels[tabId].tabs.map((t) => t.id)).toEqual([
      beforeIds[2],
      beforeIds[0],
      beforeIds[1],
    ]);
  });

  it("computes blame heat-map levels and disambiguated secondary file tab labels", () => {
    const tOld = Math.floor(new Date(2022, 8, 9, 10, 0).getTime() / 1000);
    const tMid = Math.floor(new Date(2024, 5, 1, 10, 0).getTime() / 1000);
    const tNew = Math.floor(new Date(2026, 9, 26, 10, 0).getTime() / 1000);
    expect(formatBlameDate(tOld)).toBe("2022/9/9");
    expect(formatBlameDate(0)).toBe("");

    const map = buildBlameLineMap(
      [
        { startLine: 1, lineCount: 1, author: "a", authorTime: tOld, hash: "aaa", summary: "old" },
        { startLine: 2, lineCount: 2, author: "b", authorTime: tMid, hash: "bbb", summary: "mid" },
        { startLine: 4, lineCount: 1, author: "c", authorTime: tNew, hash: "ccc", summary: "new" },
        { startLine: 5, lineCount: 1, author: "", authorTime: 0, hash: "", summary: "" },
      ],
      5,
    );
    expect(map[0]?.heatLevel).toBe(0);
    expect(blameCellBackground(map[0]!.heatLevel, false)).toBeUndefined();
    expect(map[1]?.heatLevel).toBeGreaterThan(0);
    expect(map[3]?.heatLevel).toBe(5);
    expect(blameCellBackground(map[3]!.heatLevel, false)).toContain("35%");
    expect(map[4]?.committed).toBe(false);
    expect(map[4]?.heatLevel).toBe(-1);

    const labels = buildFileTabLabels(["src/a/index.ts", "src/b/index.ts", "src/App.tsx"]);
    expect(labels.get("src/a/index.ts")).toEqual({ label: "index.ts", secondaryLabel: "a" });
    expect(labels.get("src/b/index.ts")).toEqual({ label: "index.ts", secondaryLabel: "b" });
    expect(labels.get("src/App.tsx")).toEqual({ label: "App.tsx" });
  });

  it("resolves and opens a file when called for an archived completion whose tab is not currently open", async () => {
    useApp.setState({
      tabs: {},
      sideChats: {},
      rightPanels: {},
      activeTabId: null,
      tasksOpen: true,
      completedTasks: {
        "claude:archived-1": {
          key: "claude:archived-1",
          tabId: "tab-archived",
          sessionId: "archived-1",
          harness: "claude",
          cwd: "/Users/demo/workspace",
          title: "Completed task",
          result: { at: Date.now(), summary: "done", turnIndex: 0 },
        },
      },
    });

    const ok = await useApp.getState().openFileInWorkbench("src/App.tsx", {
      tabId: "tab-archived",
      cwd: "/Users/demo/workspace",
      sessionId: "archived-1",
      knownRelative: true,
    });
    expect(ok).toBe(true);
    expect(useApp.getState().tasksOpen).toBe(false);
    const activeId = useApp.getState().activeTabId!;
    expect(useApp.getState().tabs[activeId]?.cwd).toBe("/Users/demo/workspace");
    const panel = useApp.getState().rightPanels[activeId];
    expect(panel.open).toBe(true);
    expect(panel.tabs.find((t) => t.id === panel.activeId)?.fileRevealRequest?.path).toBe("src/App.tsx");
  });

  it("opens controlled external files such as /tmp screenshots and surfaces policy blocks", async () => {
    useApp.setState({ tabs: {}, sideChats: {}, rightPanels: {}, activeTabId: null, toast: null });
    useApp.getState().newChat("/Users/demo/workspace");
    const tabId = useApp.getState().activeTabId!;

    const ok = await useApp.getState().openFileInWorkbench("/tmp/screenshot.png", { tabId });
    expect(ok).toBe(true);

    const panel = useApp.getState().rightPanels[tabId];
    expect(panel.open).toBe(true);
    const activeTab = panel.tabs.find((t) => t.id === panel.activeId);
    expect(activeTab?.kind).toBe("files");
    expect(activeTab?.fileTabs?.map((f) => f.path)).toContain("external:/tmp/screenshot.png");
    expect(activeTab?.fileRevealRequest?.path).toBe("external:/tmp/screenshot.png");

    // Viewer renders an external badge and clean absolute breadcrumb without the internal prefix.
    const viewerHtml = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        selectedPath: "external:/tmp/screenshot.png",
        fileContent: {
          path: "external:/tmp/screenshot.png",
          name: "screenshot.png",
          size: 68,
          isBinary: false,
          isImage: true,
          truncated: false,
          content: null,
          mediaType: "image/png",
          imageData: "iVBORw0KGgo=",
          language: null,
        },
        loading: false,
        error: null,
        wrapLines: false,
        markdownPreview: false,
        copiedPath: false,
        highlightLines: null,
        treeVisible: true,
        onToggleWrap: () => {},
        onToggleMarkdownPreview: () => {},
        onCopyPath: () => {},
        onRevealInFinder: () => {},
      }),
    );
    expect(viewerHtml).toContain("外部");
    expect(viewerHtml).toContain("/tmp");
    expect(viewerHtml).toContain("screenshot.png");
    expect(viewerHtml).toContain("复制绝对路径");
    expect(viewerHtml).toContain("在 Finder 中打开");
    expect(viewerHtml).not.toContain("external:/tmp");

    const screenshot = "~/.gemini/antigravity-cli/brain/example/verify/preview.png";
    expect(await useApp.getState().openFileInWorkbench(screenshot, { tabId })).toBe(true);
    const updated = useApp.getState().rightPanels[tabId];
    const selected = updated.tabs.find((t) => t.id === updated.activeId);
    expect(selected?.fileRevealRequest?.path).toBe(`external:${screenshot}`);

    const blocked = await useApp.getState().openFileInWorkbench("~/.codex/auth.json", { tabId });
    expect(blocked).toBe(false);
    expect(useApp.getState().toast?.text).toContain("敏感路径");
  });

  it("renders oversized (>5 MB) and extended raster images via helm-media:// URLs without cutoff", () => {
    const bigHtml = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        selectedPath: "assets/large-capture.png",
        fileContent: {
          path: "assets/large-capture.png",
          name: "large-capture.png",
          size: 8 * 1024 * 1024,
          isBinary: true,
          isImage: true,
          truncated: false,
          content: null,
          mediaType: "image/png",
          imageData: null,
          mediaUrl: "helm-media://localhost/big-token-1",
          absPath: "/path/to/workspace/assets/large-capture.png",
          language: null,
        },
        loading: false,
        error: null,
        wrapLines: false,
        markdownPreview: false,
        copiedPath: false,
        highlightLines: null,
        treeVisible: true,
        cwd: "/path/to/workspace",
        onToggleWrap: () => {},
        onToggleMarkdownPreview: () => {},
        onCopyPath: () => {},
      }),
    );
    expect(bigHtml).toContain('src="helm-media://localhost/big-token-1"');
    expect(bigHtml).toContain("large-capture.png");
    expect(bigHtml).toContain("8 MB");
    expect(bigHtml).not.toContain("图片文件过大");
    expect(bigHtml).toContain("点击查看大图");

    const avifHtml = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        selectedPath: "assets/sample.avif",
        fileContent: {
          path: "assets/sample.avif",
          name: "sample.avif",
          size: 120 * 1024,
          isBinary: false,
          isImage: true,
          truncated: false,
          content: null,
          mediaType: "image/avif",
          imageData: null,
          mediaUrl: "helm-media://localhost/avif-token",
          absPath: "/path/to/workspace/assets/sample.avif",
          language: null,
        },
        loading: false,
        error: null,
        wrapLines: false,
        markdownPreview: false,
        copiedPath: false,
        highlightLines: null,
        treeVisible: true,
        cwd: "/path/to/workspace",
        onToggleWrap: () => {},
        onToggleMarkdownPreview: () => {},
        onCopyPath: () => {},
      }),
    );
    expect(avifHtml).toContain('src="helm-media://localhost/avif-token"');
    expect(avifHtml).toContain("sample.avif");
  });

  it("renders sandboxed HTML, SVG, CSV, video, audio, and PDF previews and supports source switching", () => {
    const htmlWithProtocol = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        selectedPath: "docs/demo.html",
        fileContent: {
          path: "docs/demo.html",
          name: "demo.html",
          size: 4096,
          isBinary: false,
          isImage: false,
          truncated: false,
          content: "<!doctype html><h1>Preview</h1>",
          mediaType: null,
          imageData: null,
          previewUrl: "helm-preview://localhost/tok-1/docs/demo.html",
          stamp: "f:10.0:4096:1",
          language: "html",
        },
        loading: false,
        error: null,
        wrapLines: false,
        markdownPreview: true,
        previewMode: true,
        copiedPath: false,
        onToggleWrap: noop,
        onToggleMarkdownPreview: noop,
        onCopyPath: noop,
      }),
    );
    expect(htmlWithProtocol).toContain('src="helm-preview://localhost/tok-1/docs/demo.html?v=f%3A10.0%3A4096%3A1"');
    expect(htmlWithProtocol).toContain('sandbox="allow-scripts allow-forms allow-popups"');
    expect(htmlWithProtocol).not.toContain("allow-same-origin");
    expect(htmlWithProtocol).not.toContain("allow-modals");
    expect(htmlWithProtocol).toContain("源码");
    expect(htmlWithProtocol).toContain("预览");

    const htmlSrcDoc = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        selectedPath: "docs/demo.html",
        fileContent: {
          path: "docs/demo.html",
          name: "demo.html",
          size: 32,
          isBinary: false,
          isImage: false,
          truncated: false,
          content: "<!doctype html><p>Inline</p>",
          mediaType: null,
          imageData: null,
          language: "html",
        },
        loading: false,
        error: null,
        wrapLines: false,
        markdownPreview: true,
        previewMode: true,
        copiedPath: false,
        onToggleWrap: noop,
        onToggleMarkdownPreview: noop,
        onCopyPath: noop,
      }),
    );
    expect(htmlSrcDoc).toContain("srcDoc=");
    expect(htmlSrcDoc).toContain("Inline");

    const svgHtml = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        selectedPath: "assets/icon.svg",
        fileContent: {
          path: "assets/icon.svg",
          name: "icon.svg",
          size: 120,
          isBinary: false,
          isImage: false,
          truncated: false,
          content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>',
          mediaType: "image/svg+xml",
          imageData: null,
          language: "xml",
        },
        loading: false,
        error: null,
        wrapLines: false,
        markdownPreview: true,
        previewMode: true,
        copiedPath: false,
        onToggleWrap: noop,
        onToggleMarkdownPreview: noop,
        onCopyPath: noop,
      }),
    );
    expect(svgHtml).toContain("data:image/svg+xml;charset=utf-8,");
    expect(svgHtml).toContain("preview-checkerboard");
    expect(svgHtml).toContain("源码");
    expect(svgHtml).toContain("预览");

    const csvHtml = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        selectedPath: "data/metrics.csv",
        fileContent: {
          path: "data/metrics.csv",
          name: "metrics.csv",
          size: 64,
          isBinary: false,
          isImage: false,
          truncated: false,
          content: "Name,Score\nAlice,99\nBob,88\n",
          mediaType: null,
          imageData: null,
          language: null,
        },
        loading: false,
        error: null,
        wrapLines: false,
        markdownPreview: true,
        previewMode: true,
        copiedPath: false,
        onToggleWrap: noop,
        onToggleMarkdownPreview: noop,
        onCopyPath: noop,
      }),
    );
    expect(csvHtml).toContain("<table");
    expect(csvHtml).toContain("Alice");
    expect(csvHtml).toContain("99");

    const videoHtml = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        selectedPath: "clips/demo.mp4",
        fileContent: {
          path: "clips/demo.mp4",
          name: "demo.mp4",
          size: 1024 * 1024,
          isBinary: true,
          isImage: false,
          truncated: false,
          content: null,
          mediaType: "video/mp4",
          imageData: null,
          mediaUrl: "helm-media://localhost/vid-1",
          language: null,
        },
        loading: false,
        error: null,
        wrapLines: false,
        markdownPreview: true,
        copiedPath: false,
        onToggleWrap: noop,
        onToggleMarkdownPreview: noop,
        onCopyPath: noop,
      }),
    );
    expect(videoHtml).toContain("<video");
    expect(videoHtml).toContain('src="helm-media://localhost/vid-1"');

    const audioHtml = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        selectedPath: "clips/voice.mp3",
        fileContent: {
          path: "clips/voice.mp3",
          name: "voice.mp3",
          size: 512 * 1024,
          isBinary: true,
          isImage: false,
          truncated: false,
          content: null,
          mediaType: "audio/mpeg",
          imageData: null,
          mediaUrl: "helm-media://localhost/aud-1",
          language: null,
        },
        loading: false,
        error: null,
        wrapLines: false,
        markdownPreview: true,
        copiedPath: false,
        onToggleWrap: noop,
        onToggleMarkdownPreview: noop,
        onCopyPath: noop,
      }),
    );
    expect(audioHtml).toContain("<audio");
    expect(audioHtml).toContain('src="helm-media://localhost/aud-1"');

    const pdfHtml = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        selectedPath: "docs/spec.pdf",
        fileContent: {
          path: "docs/spec.pdf",
          name: "spec.pdf",
          size: 204800,
          isBinary: true,
          isImage: false,
          truncated: false,
          content: null,
          mediaType: "application/pdf",
          imageData: null,
          mediaUrl: "helm-media://localhost/pdf-1",
          language: null,
        },
        loading: false,
        error: null,
        wrapLines: false,
        markdownPreview: true,
        copiedPath: false,
        onToggleWrap: noop,
        onToggleMarkdownPreview: noop,
        onCopyPath: noop,
      }),
    );
    expect(pdfHtml).toContain("<iframe");
    expect(pdfHtml).toContain('src="helm-media://localhost/pdf-1"');
    expect(pdfHtml).not.toContain("sandbox=");

    expect(defaultPreviewModeForReveal()).toBe(true);
    expect(defaultPreviewModeForReveal({ line: 42 })).toBe(false);
    expect(defaultPreviewModeForReveal({ fromHistory: true, restoreSelectionText: "abc" })).toBe(false);
    expect(defaultPreviewModeForReveal({ fromHistory: true })).toBe(true);
  });

  it("renders decompiled jar dependency with clean breadcrumbs, dependency badge, banner, and Java highlighting", () => {
    const jarPath = "jar:/path/to/demo-lib-1.0.0.jar!com/example/dep/WidgetParam.class";
    const html = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        selectedPath: jarPath,
        fileContent: {
          path: jarPath,
          name: "WidgetParam.class",
          size: 256,
          isBinary: false,
          isImage: false,
          truncated: false,
          content: "package com.example.dep;\n\npublic final class WidgetParam {\n  public String name;\n}\n",
          mediaType: null,
          imageData: null,
          language: "java",
          originLabel: "demo-lib-1.0.0.jar",
          isDecompiled: true,
        },
        loading: false,
        error: null,
        wrapLines: false,
        markdownPreview: false,
        copiedPath: false,
        onToggleWrap: noop,
        onToggleMarkdownPreview: noop,
        onCopyPath: noop,
      }),
    );

    expect(html).toContain("com / example / dep");
    expect(html).toContain("WidgetParam.class");
    expect(html).toContain(">依赖<");
    expect(html).toContain("反编译 .class 文件 · demo-lib-1.0.0.jar");
    expect(html).toContain("hljs-keyword");
    expect(html).not.toContain("jar:/path/to/");
    expect(html).not.toContain(">外部<");
  });

  it("renders sources-jar and Rust external dependencies with read-only dependency banner and badge", () => {
    const sourcesJarPath = "jar:/path/to/demo-lib-1.0.0-sources.jar!com/example/dep/WidgetParam.java";
    const sourcesHtml = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        selectedPath: sourcesJarPath,
        fileContent: {
          path: sourcesJarPath,
          name: "WidgetParam.java",
          size: 180,
          isBinary: false,
          isImage: false,
          truncated: false,
          content: "package com.example.dep;\npublic class WidgetParam {}\n",
          mediaType: null,
          imageData: null,
          language: "java",
          originLabel: "demo-lib-1.0.0-sources.jar",
          isDecompiled: false,
        },
        loading: false,
        error: null,
        wrapLines: false,
        markdownPreview: false,
        copiedPath: false,
        onToggleWrap: noop,
        onToggleMarkdownPreview: noop,
        onCopyPath: noop,
      }),
    );

    expect(sourcesHtml).toContain("com / example / dep");
    expect(sourcesHtml).toContain("WidgetParam.java");
    expect(sourcesHtml).toContain(">依赖<");
    expect(sourcesHtml).toContain("外部依赖只读源码 · demo-lib-1.0.0-sources.jar");
    expect(sourcesHtml).not.toContain("反编译 .class 文件");
    expect(sourcesHtml).not.toContain("jar:/path/to/");

    const rustExternalPath = "external:/path/to/cargo/serde/src/lib.rs";
    const rustHtml = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        selectedPath: rustExternalPath,
        fileContent: {
          path: rustExternalPath,
          name: "lib.rs",
          size: 120,
          isBinary: false,
          isImage: false,
          truncated: false,
          content: "pub trait Serialize {}\n",
          mediaType: null,
          imageData: null,
          language: "rust",
          originLabel: "serde 1.0.0",
          isDecompiled: false,
        },
        loading: false,
        error: null,
        wrapLines: false,
        markdownPreview: false,
        copiedPath: false,
        onToggleWrap: noop,
        onToggleMarkdownPreview: noop,
        onCopyPath: noop,
      }),
    );

    expect(rustHtml).toContain(">依赖<");
    expect(rustHtml).not.toContain(">外部<");
    expect(rustHtml).toContain("外部依赖只读源码 · serde 1.0.0");
    expect(rustHtml).toContain("lib.rs");
    expect(rustHtml).not.toContain("external:/path/to/");
  });

  it("preserves jar virtual dependency paths intact in openFileInWorkbench", async () => {
    useApp.setState({ tabs: {}, sideChats: {}, rightPanels: {}, activeTabId: null });
    useApp.getState().newChat("/path/to/workspace");
    const tabId = useApp.getState().activeTabId!;

    const jarPath = "jar:/path/to/demo-lib-1.0.0.jar!com/example/dep/WidgetParam.class";
    const ok = await useApp.getState().openFileInWorkbench(jarPath, {
      tabId,
      knownRelative: true,
      line: 7,
    });
    expect(ok).toBe(true);

    const panel = useApp.getState().rightPanels[tabId];
    const activeTab = panel.tabs.find((t) => t.id === panel.activeId);
    expect(activeTab?.kind).toBe("files");
    expect(activeTab?.fileTabs?.map((f) => f.path)).toEqual([jarPath]);
    expect(activeTab?.fileRevealRequest?.path).toBe(jarPath);
    expect(activeTab?.fileRevealRequest?.line).toBe(7);
  });

  it("filters restorable jar and jdk virtual dependency tabs safely", () => {
    const jarValid = "jar:/path/to/demo-lib-1.0.0.jar!com/example/dep/WidgetParam.class";
    const jdkValid = "jdk:/java.base/java/lang/String.java";
    const tabs = [
      { path: "src/App.tsx", line: 10 },
      { path: "external:/path/to/cargo/serde/src/lib.rs" },
      { path: jarValid, line: 4 },
      { path: jdkValid },
      { path: "jar:/path/to/../escape.jar!com/example/dep/WidgetParam.class" },
      { path: "jar:/path/to/demo-lib-1.0.0.jar!com/example/../../etc/passwd" },
      { path: "jar:/path/to/no-entry.jar!" },
      { path: "jdk:/java.base/../../etc/passwd" },
    ];

    expect(filterRestorableFileTabs(tabs).map((t) => t.path)).toEqual([
      "src/App.tsx",
      "external:/path/to/cargo/serde/src/lib.rs",
      jarValid,
      jdkValid,
    ]);

    expect(filterRestorableFileTabs(tabs, { skipExternal: true }).map((t) => t.path)).toEqual([
      "src/App.tsx",
    ]);
  });

});

describe("DirLoadingTracker", () => {
  it("invalidates in-flight ancestor loads across tree generation resets without leaking tokens", () => {
    const tracker = createDirLoadingTracker(1);
    const t1 = beginDirLoad(tracker, "opensource", 1);
    const t2 = beginDirLoad(tracker, "opensource/Helm/docs", 1);
    expect(t1).not.toBeNull();
    expect(t2).not.toBeNull();

    // Simulate refreshTree advancing treeGenRef before earlier loads settle.
    resetDirLoadingTracker(tracker, 2);

    expect(finishDirLoad(tracker, "opensource", t1!)).toBe(false);
    expect(finishDirLoad(tracker, "opensource/Helm/docs", t2!)).toBe(false);
    expect(beginDirLoad(tracker, "opensource", 1)).toBeNull();

    const t3 = beginDirLoad(tracker, "opensource", 2);
    expect(t3).not.toBeNull();
    expect(finishDirLoad(tracker, "opensource", t3!)).toBe(true);
  });

  it("keeps spinner active until the latest overlapping load for the same directory finishes", () => {
    const tracker = createDirLoadingTracker(3);
    const first = beginDirLoad(tracker, "src/ui", 3);
    const second = beginDirLoad(tracker, "src/ui", 3);
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);

    expect(finishDirLoad(tracker, "src/ui", first!)).toBe(false);
    expect(finishDirLoad(tracker, "src/ui", second!)).toBe(true);
  });
});

describe("Editable FileViewerPanel and collapsible FileTreePanel", () => {
  const viewerBase = {
    selectedPath: null as string | null,
    fileContent: null as WorkspaceFileContent | null,
    loading: false,
    error: null as string | null,
    wrapLines: false,
    markdownPreview: false,
    copiedPath: false,
    active: true,
    onToggleWrap: noop,
    onToggleMarkdownPreview: noop,
    onCopyPath: noop,
  };

  it("renders editable textarea overlay, dirty save/discard actions, conflict banner, and IDE status bar", () => {
    const javaFile: WorkspaceFileContent = {
      path: "src/main/java/com/example/Demo.java",
      name: "Demo.java",
      size: 120,
      isBinary: false,
      isImage: false,
      truncated: false,
      content: "public class Demo {\n    void run() {}\n}\n",
      mediaType: null,
      imageData: null,
      language: "java",
      stamp: "f:1:120:1",
    };

    const html = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        ...viewerBase,
        selectedPath: javaFile.path,
        fileContent: javaFile,
        draftText: "public class Demo {\n    void run() { /* edited */ }\n}",
        dirty: true,
        externalConflict: true,
        onDraftChange: noop,
        onSave: noop,
        onDiscardDraft: noop,
        onReloadFromDisk: noop,
      }),
    );

    expect(html).toContain('aria-label="编辑代码"');
    expect(html).toContain("保存");
    expect(html).toContain('aria-label="放弃修改"');
    expect(html).toContain("文件已在外部修改");
    expect(html).toContain("重新加载");
    expect(html).toContain("覆盖保存");
    expect(html).toContain("4 空格");
    expect(html).toContain("LF");
    expect(html).toContain("未保存");
  });

  it("keeps external/dependency/truncated files strictly read-only with a read-only indicator", () => {
    const depFile: WorkspaceFileContent = {
      path: "jar:/path/to/lib.jar!com/example/Lib.class",
      name: "Lib.class",
      size: 64,
      isBinary: false,
      isImage: false,
      truncated: false,
      content: "public class Lib {}\n",
      mediaType: null,
      imageData: null,
      language: "java",
      originLabel: "lib.jar",
      isDecompiled: true,
    };

    const html = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        ...viewerBase,
        selectedPath: depFile.path,
        fileContent: depFile,
        onDraftChange: noop,
        onSave: noop,
      }),
    );

    expect(html).not.toContain('aria-label="编辑代码"');
    expect(html).toContain("只读");
  });

  it("resolves tree visibility and collapse availability across wide and narrow modes", () => {
    const cases: Array<[Parameters<typeof resolveFileTreeVisibility>[0], ReturnType<typeof resolveFileTreeVisibility>]> = [
      [{ isWide: true, treeHidden: false, hasSelectedFile: false }, { isTreeVisible: true, canCollapseTree: true }],
      [{ isWide: true, treeHidden: true, hasSelectedFile: false }, { isTreeVisible: false, canCollapseTree: true }],
      [{ isWide: false, treeHidden: true, hasSelectedFile: false }, { isTreeVisible: true, canCollapseTree: false }],
      [{ isWide: false, treeHidden: false, hasSelectedFile: true }, { isTreeVisible: true, canCollapseTree: true }],
      [{ isWide: false, treeHidden: true, hasSelectedFile: true }, { isTreeVisible: false, canCollapseTree: true }],
    ];
    for (const [input, expected] of cases) {
      expect(resolveFileTreeVisibility(input)).toEqual(expected);
    }
  });

  it("defers tree locate while hidden and restores saved scroll only when no locate is pending", () => {
    const base = {
      visible: true,
      viewportHeight: 420,
      isSearching: false,
      wasVisible: false,
      savedScrollTop: 260,
      treeScrollSeq: 2,
      lastConsumedSeq: 1,
      selectedPath: "src/target.ts" as string | null,
      targetNodeIndex: 18,
    };

    // Hidden, zero-size, or searching defers locate without consuming treeScrollSeq.
    expect(resolveTreeScrollAction({ ...base, visible: false })).toEqual({ kind: "defer" });
    expect(resolveTreeScrollAction({ ...base, viewportHeight: 0 })).toEqual({ kind: "defer" });
    expect(resolveTreeScrollAction({ ...base, isSearching: true })).toEqual({ kind: "defer" });

    // Once visible again with the target node ready, locate wins over stale savedScrollTop.
    expect(resolveTreeScrollAction(base)).toEqual({ kind: "locate", seq: 2, nodeIndex: 18 });

    // If re-opened before directory loading finishes, restore prior scroll without consuming seq,
    // then locate once the node appears.
    expect(resolveTreeScrollAction({ ...base, targetNodeIndex: -1 })).toEqual({
      kind: "restore",
      scrollTop: 260,
    });
    expect(resolveTreeScrollAction({ ...base, wasVisible: true, targetNodeIndex: -1 })).toEqual({
      kind: "defer",
    });
    expect(resolveTreeScrollAction({ ...base, wasVisible: true, targetNodeIndex: 18 })).toEqual({
      kind: "locate",
      seq: 2,
      nodeIndex: 18,
    });

    // Without a pending locate request, re-expanding restores saved scroll position.
    expect(resolveTreeScrollAction({ ...base, lastConsumedSeq: 2 })).toEqual({
      kind: "restore",
      scrollTop: 260,
    });
    expect(resolveTreeScrollAction({ ...base, lastConsumedSeq: 2, wasVisible: true })).toEqual({
      kind: "noop",
    });
    expect(resolveTreeScrollAction({ ...base, lastConsumedSeq: 2, savedScrollTop: 0 })).toEqual({
      kind: "noop",
    });
  });

  it("renders a single borderless tree collapse/restore toggle with aria-controls and no duplicates", () => {
    const controlsId = "files-tree-test";
    const expectBorderlessButton = (html: string, label: string) => {
      const btn = html.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`))?.[0] ?? "";
      expect(btn).not.toBe("");
      expect(btn).not.toContain("border-line");
      expect(btn).not.toContain("bg-surface-2");
    };
    const treeBaseProps = {
      cwd: "/path/to/workspace",
      isWide: true,
      treeWidth: 180,
      sortOrder: "asc" as const,
      showHidden: false,
      searchQuery: "",
      isSearching: false,
      searchLoading: false,
      searchError: null,
      searchResults: [] as WorkspaceFileEntry[],
      rootLoading: false,
      treeError: null,
      nodes: [],
      expandedCount: 0,
      selectedPath: null,
      refreshing: false,
      onToggleSort: noop,
      onToggleHidden: noop,
      onCollapseAll: noop,
      onRefresh: noop,
      onSearchChange: noop,
      onSearchClear: noop,
      onCompositionStart: noop,
      onCompositionEnd: noop,
      onSelectEntry: noop,
    };

    const treeHtml = renderToStaticMarkup(
      createElement(FileTreePanel, {
        ...treeBaseProps,
        visible: true,
        treeControlsId: controlsId,
        onCollapseTree: noop,
      }),
    );
    expectBorderlessButton(treeHtml, "收起文件树");
    expect(treeHtml).toContain('aria-expanded="true"');
    expect(treeHtml).toContain(`aria-controls="${controlsId}"`);
    expect(treeHtml).toContain("truncate");

    // Narrow empty state omits onCollapseTree so no dead button renders.
    const narrowEmptyTreeHtml = renderToStaticMarkup(
      createElement(FileTreePanel, {
        ...treeBaseProps,
        isWide: false,
        onCollapseTree: undefined,
      }),
    );
    expect(narrowEmptyTreeHtml).not.toContain('aria-label="收起文件树"');

    const openFile: WorkspaceFileContent = {
      path: "src/app.ts",
      name: "app.ts",
      size: 20,
      isBinary: false,
      isImage: false,
      truncated: false,
      content: "export const ok = 1;\n",
      mediaType: null,
      imageData: null,
      language: "typescript",
    };

    for (const target of [
      { selectedPath: null, fileContent: null },
      { selectedPath: openFile.path, fileContent: openFile },
    ]) {
      const visibleHtml = renderToStaticMarkup(
        createElement(FileViewerPanel, {
          ...viewerBase,
          ...target,
          treeVisible: true,
          treeControlsId: controlsId,
          onToggleTree: noop,
        }),
      );
      expect(visibleHtml).not.toContain('aria-label="收起文件树"');
      expect(visibleHtml).not.toContain('aria-label="展开文件树"');

      const hiddenHtml = renderToStaticMarkup(
        createElement(FileViewerPanel, {
          ...viewerBase,
          ...target,
          treeVisible: false,
          treeControlsId: controlsId,
          onToggleTree: noop,
        }),
      );
      expect((hiddenHtml.match(/aria-label="展开文件树"/g) ?? []).length).toBe(1);
      expect(hiddenHtml).toContain('aria-expanded="false"');
      expect(hiddenHtml).toContain(`aria-controls="${controlsId}"`);
      expectBorderlessButton(hiddenHtml, "展开文件树");
      if (!target.selectedPath) {
        expect(hiddenHtml).toContain("展开左侧文件树");
      }
    }
  });
});
