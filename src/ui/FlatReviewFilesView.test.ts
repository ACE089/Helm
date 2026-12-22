import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceGitSnapshot } from "../bridge/types";
import { useApp } from "../app-store";
import { mapAcpToolCall } from "../chat/acp-tool-mapping";
import type { Block, Item } from "../chat/types";
import { useReviewStore } from "../review/store";
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from "../settings";
import { ChatChangesCard } from "./ChatChangesCard";
import { extractChangedFiles } from "./ChangesDrawer";
import { MessageList } from "./MessageList";
import { SessionChangesView } from "./ReviewPane";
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
        unpushedCommits: 0,
        hasHead: true,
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

function assistant(blocks: Block[]): Item {
  return { kind: "assistant", id: "answer", messageId: "answer", streamed: false, blocks };
}

function acpTool(id: string, update: Record<string, unknown>): Block {
  return { kind: "tool", id, inputJson: "{}", childCount: 0, ...mapAcpToolCall(update) };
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
        editGroupId: "assistant-1",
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

  it("omits the chat card when a read-only turn overlaps a workspace edit", () => {
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
    useApp.getState().newChat("/work");
    const tabId = useApp.getState().activeTabId!;
    const tab = useApp.getState().tabs[tabId];
    useReviewStore.setState({ turnsBySession: { [tabId]: [{
      key: `${tabId}#0`, sessionKey: tabId, cwd: tab.cwd, turnIndex: 0,
      userItemId: "question", promptHash: "", promptPreview: "Explain this file",
      status: "done", startedAtMs: 1, endedAtMs: 2, start: [], end: [],
      hunksDropped: false,
      files: [{
        repoRelPath: ".", path: "external.ts", workspaceRelPath: "external.ts",
        oldPath: null, status: "modified", additions: 0, deletions: 40, isBinary: false, diff: null,
      }],
    }] } });
    try {
      const items: Item[] = [
        { kind: "user", id: "question", text: "Explain this file", images: [] },
        assistant([{ kind: "text", text: "Here is the explanation." }]),
      ];
      const html = renderToStaticMarkup(createElement(MessageList, { tab: { ...tab, chat: { ...tab.chat, items } } }));
      expect(html).toContain("Here is the explanation.");
      expect(html).not.toContain("个文件已变更");
    } finally {
      useReviewStore.getState().resetForTest();
      vi.unstubAllGlobals();
    }
  });

  it("shows only confirmed tool patches even when the workspace has other edits in the same file", () => {
    const snapshot = makeSnapshot();
    const cwd = snapshot.cwd;
    const path = "ExampleApp/src/styles.css";
    const applied = acpTool("applied", {
      kind: "edit", status: "completed",
      rawInput: { path, fileChanges: [
        { path, kind: { type: "update" }, diff: "@@ -10 +10 @@\n-old-style\n+session-style\n" },
        { path: "ExampleApp/added.txt", kind: { type: "add" }, diff: "new file\n" },
        { path: "ExampleApp/removed.txt", kind: { type: "delete" }, diff: "old file\n" },
      ] },
    });
    const pending = acpTool("pending", {
      kind: "edit", status: "in_progress", content: [{ type: "diff", path: "pending.ts", newText: "pending edit" }],
    });
    const script = acpTool("script", {
      kind: "execute", status: "completed", rawInput: { command: "write to external.ts" },
    });
    const files = extractChangedFiles([assistant([applied, pending, script])], cwd);
    expect(files.map(({ relPath, added, removed }) => [relPath, added, removed])).toEqual([
      [path, 1, 1],
      ["ExampleApp/added.txt", 1, 0],
      ["ExampleApp/removed.txt", 0, 1],
    ]);

    const html = renderToStaticMarkup(createElement(SessionChangesView, { files, onJumpToFile: () => {} }));
    expect(html.replace(/<[^>]*>/g, "")).toContain("session-style");
    expect(html).not.toContain("syntax-highlight.ts");
    expect(html).not.toContain("pending.ts");
    expect(flattenSnapshotFiles(snapshot)[0]).toMatchObject({ additions: 187, deletions: 12 });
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

  it("disambiguates multi-repo same-name files by longest suffix match and rejects ambiguous bare paths", () => {
    const candidates = [
      { key: "repo-a::src/index.ts", paths: ["repo-a/src/index.ts", "src/index.ts"] },
      { key: "repo-b::src/index.ts", paths: ["repo-b/src/index.ts", "src/index.ts"] },
    ];

    expect(matchReviewFilePath("/path/to/workspace/repo-b/src/index.ts", candidates)).toBe(
      "repo-b::src/index.ts",
    );
    expect(matchReviewFilePath("repo-a/src/index.ts", candidates)).toBe("repo-a::src/index.ts");
    expect(matchReviewFilePath("repo-b/src/index.ts", candidates)).toBe("repo-b::src/index.ts");
    // Ambiguous bare repo-relative path across two repos must not silently jump to the wrong repo.
    expect(matchReviewFilePath("src/index.ts", candidates)).toBeNull();
    expect(matchReviewFilePath("index.ts", candidates)).toBeNull();
  });

  it("preserves both stagedFile and unstagedFile for partially staged files in flattenSnapshotFiles", () => {
    const entries = flattenSnapshotFiles(makeSnapshot());
    expect(entries[0].stagedFile).toMatchObject({ path: "src/styles.css", staged: true, additions: 100 });
    expect(entries[0].unstagedFile).toMatchObject({ path: "src/styles.css", staged: false, additions: 87 });
    expect(entries[1].stagedFile).toBeNull();
    expect(entries[1].unstagedFile).toMatchObject({ path: "src/ui/syntax-highlight.ts", staged: false });
  });
});
