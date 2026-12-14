import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { WorkspaceGitSnapshot } from "../bridge/types";
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from "../settings";
import { ChatChangesCard } from "./ChatChangesCard";
import { flattenSnapshotFiles, matchReviewFilePath } from "./FlatReviewFilesView";

function makeSnapshot(): WorkspaceGitSnapshot {
  return {
    cwd: "/Users/demo/ExampleWorkspace",
    repos: [
      {
        relPath: "ExampleApp",
        absPath: "/Users/demo/ExampleWorkspace/ExampleApp",
        name: "ExampleApp",
        branch: "main",
        upstream: null,
        detached: false,
        ahead: 0,
        behind: 0,
        staged: [
          {
            path: "src/styles.css",
            workspaceRelPath: "ExampleApp/src/styles.css",
            status: "modified",
            staged: true,
            additions: 100,
            deletions: 5,
            oldPath: null,
          },
        ],
        unstaged: [
          {
            path: "src/styles.css",
            workspaceRelPath: "ExampleApp/src/styles.css",
            status: "modified",
            staged: false,
            additions: 87,
            deletions: 7,
            oldPath: null,
          },
          {
            path: "src/ui/syntax-highlight.ts",
            workspaceRelPath: "ExampleApp/src/ui/syntax-highlight.ts",
            status: "untracked",
            staged: false,
            additions: 369,
            deletions: 0,
            oldPath: null,
          },
        ],
        totalChanged: 2,
        additions: 556,
        deletions: 12,
        error: null,
      },
    ],
    totalChangedFiles: 2,
    totalAdditions: 556,
    totalDeletions: 12,
    scannedAtMs: Date.now(),
  };
}

describe("FlatReviewFilesView helpers and ChatChangesCard", () => {
  it("flattens multi-repo staged + unstaged changes into deduplicated file entries", () => {
    const entries = flattenSnapshotFiles(makeSnapshot());
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      key: "ExampleApp::src/styles.css",
      fileName: "styles.css",
      dirPath: "ExampleApp/src",
      additions: 187,
      deletions: 12,
    });
    expect(entries[1]).toMatchObject({
      key: "ExampleApp::src/ui/syntax-highlight.ts",
      fileName: "syntax-highlight.ts",
      dirPath: "ExampleApp/src/ui",
      additions: 369,
      deletions: 0,
    });
  });

  it("matches absolute, workspace-relative, and repo-relative paths for Review reveal", () => {
    const entries = flattenSnapshotFiles(makeSnapshot());
    const candidates = entries.map((entry) => ({
      key: entry.key,
      paths: [entry.file.workspaceRelPath, entry.file.path],
    }));

    expect(matchReviewFilePath("ExampleApp/src/styles.css", candidates)).toBe("ExampleApp::src/styles.css");
    expect(
      matchReviewFilePath("/Users/demo/ExampleWorkspace/ExampleApp/src/ui/syntax-highlight.ts", candidates),
    ).toBe("ExampleApp::src/ui/syntax-highlight.ts");
    expect(matchReviewFilePath("./src/styles.css", candidates)).toBe("ExampleApp::src/styles.css");
    expect(matchReviewFilePath("nonexistent.ts", candidates)).toBeNull();
  });

  it("renders inline ChatChangesCard summary with Review jump button", () => {
    const html = renderToStaticMarkup(
      createElement(ChatChangesCard, {
        tabId: "tab-1",
        files: [
          {
            filePath: "/Users/demo/app/src/app-store.ts",
            relPath: "src/app-store.ts",
            fileName: "app-store.ts",
            dirPath: "src",
            added: 224,
            removed: 16,
            pending: false,
            operations: [],
          },
          {
            filePath: "/Users/demo/app/src/styles.css",
            relPath: "src/styles.css",
            fileName: "styles.css",
            dirPath: "src",
            added: 10,
            removed: 2,
            pending: false,
            operations: [],
          },
        ],
      }),
    );

    expect(html).toContain("2 个文件已变更");
    expect(html).toContain("+234");
    expect(html).toContain("-18");
    expect(html).toContain("Review");
  });

  it("persists reviewViewMode with repo default and validates stored values", () => {
    const store = new Map<string, string>();
    const prevStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      },
    });
    try {
      expect(DEFAULT_SETTINGS.reviewViewMode).toBe("repo");
      expect(loadSettings().reviewViewMode).toBe("repo");

      saveSettings({ ...DEFAULT_SETTINGS, reviewViewMode: "files" });
      expect(loadSettings().reviewViewMode).toBe("files");

      store.set("claude-helm.settings", JSON.stringify({ reviewViewMode: "invalid" }));
      expect(loadSettings().reviewViewMode).toBe("repo");
    } finally {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: prevStorage,
      });
    }
  });
});
