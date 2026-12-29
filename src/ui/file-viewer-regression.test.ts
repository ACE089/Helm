import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { createMockBridge } from "../bridge/mock";
import type { Bridge, GitBlameRange, WorkspaceFileContent, WorkspaceFileEntry } from "../bridge/types";

const mockBridge = createMockBridge("default");

vi.mock("../bridge", () => ({
  bridge: new Proxy({} as Bridge, {
    get(_target, property) {
      return mockBridge[property as keyof Bridge];
    },
  }),
}));

import {
  computeEditorSelectionSnapshot,
  FileViewerPanel,
  parseGoToLineInput,
  resolveEffectiveCodeScrollTop,
  shouldHandleFileViewerShortcut,
  sortWorkspaceEntries,
  uncachedRevealDirs,
} from "./FilesPane";
import { EditorHistory } from "./code-editor-engine";
import { computeVerticalRevealDelta, syncEditorHistoryForFile } from "./CodeEditorSurface";
import { alignBlameLineMap, buildBlameLineMap } from "./file-blame";
import { reloadDiskThenClearDraft } from "./file-draft-reload";
import {
  DEFAULT_MAX_TABLE_CELLS,
  DEFAULT_MAX_TABLE_COLUMNS,
  parseDelimitedTable,
} from "./file-preview";
import {
  reconcileEditingQueueIndex,
  resolveQueuedItemIndex,
} from "../chat/composer-model";
import { filterRestorableFileTabs } from "../persistence";

function makeContent(overrides: Partial<WorkspaceFileContent>): WorkspaceFileContent {
  return {
    path: "notes.md",
    name: "notes.md",
    size: 20,
    isBinary: false,
    isImage: false,
    truncated: false,
    content: "disk content",
    mediaType: null,
    imageData: null,
    language: "markdown",
    stamp: "stamp-1",
    ...overrides,
  };
}

function makeEntry(name: string, path: string, isDir = false): WorkspaceFileEntry {
  return { name, path, isDir, size: null, isHidden: name.startsWith(".") };
}

function blameRange(startLine: number, author: string, hash: string, authorTime: number): GitBlameRange {
  return { startLine, lineCount: 1, author, authorTime, hash, summary: `${author} summary` };
}

describe("disk reload and draft preservation (B02, B03)", () => {
  it("keeps draft and old content untouched when disk reload fails", async () => {
    const calls: string[] = [];
    const ok = await reloadDiskThenClearDraft({
      readDisk: async () => {
        throw new Error("file unreadable");
      },
      applyLoadedContent: () => {
        calls.push("apply");
      },
      clearDraft: () => {
        calls.push("clear");
      },
      onError: (err) => {
        calls.push(`error:${err instanceof Error ? err.message : String(err)}`);
      },
    });
    expect(ok).toBe(false);
    expect(calls).toEqual(["error:file unreadable"]);
  });

  it("applies freshly read disk content before clearing the draft on success", async () => {
    const order: string[] = [];
    let applied: WorkspaceFileContent | null = null;
    let draftCleared = false;
    const fresh = makeContent({ content: "external v2 from disk", stamp: "stamp-2" });

    const ok = await reloadDiskThenClearDraft({
      readDisk: async () => fresh,
      applyLoadedContent: (data) => {
        order.push("apply");
        applied = data;
      },
      clearDraft: () => {
        expect(applied).toBe(fresh);
        order.push("clear");
        draftCleared = true;
      },
      onError: () => {
        order.push("error");
      },
    });
    expect(ok).toBe(true);
    expect(draftCleared).toBe(true);
    expect(applied).toBe(fresh);
    expect(order).toEqual(["apply", "clear"]);
  });
});

describe("undo history across save, file switch and external reload (B04)", () => {
  it("keeps undo entries after saving without resetting on stamp-only fileKey changes", () => {
    const key = "cwd::src/a-save.ts";
    const baseText = "line 1\n";
    let history = new EditorHistory({ text: baseText, selectionStart: 0, selectionEnd: 0 });
    history.push({ text: "line 1 edited\n", selectionStart: 6, selectionEnd: 6 }, { forceBreak: true });

    const afterSave = syncEditorHistoryForFile(history, key, key, "line 1 edited\n", { start: 6, end: 6 });
    expect(afterSave.switchedFile).toBe(false);
    expect(afterSave.history.canUndo()).toBe(true);
    expect(afterSave.history.undo()?.text).toBe(baseText);
  });

  it("restores per-file undo history and selection across file switches and preview remounts", () => {
    const keyA = "cwd::src/switch-a.ts";
    const keyB = "cwd::src/switch-b.ts";
    let histA = new EditorHistory({ text: "a0\n", selectionStart: 0, selectionEnd: 0 });
    const initialA = syncEditorHistoryForFile(new EditorHistory(), null, keyA, "a0\n", { start: 0, end: 0 });
    histA = initialA.history;
    histA.push({ text: "a0 edited\n", selectionStart: 7, selectionEnd: 9 }, { forceBreak: true });

    const onB = syncEditorHistoryForFile(histA, keyA, keyB, "b0\n", { start: 0, end: 0 });
    expect(onB.switchedFile).toBe(true);
    onB.history.push({ text: "b0 edited\n", selectionStart: 3, selectionEnd: 3 }, { forceBreak: true });

    const backToA = syncEditorHistoryForFile(onB.history, keyB, keyA, "a0 edited\n", { start: 0, end: 0 });
    expect(backToA.history).toBe(histA);
    expect(backToA.history.canUndo()).toBe(true);
    expect(backToA.selection).toEqual({ start: 7, end: 9 });
    expect(backToA.history.undo()?.text).toBe("a0\n");

    const backToB = syncEditorHistoryForFile(histA, keyA, keyB, "b0 edited\n", { start: 0, end: 0 });
    expect(backToB.history.canUndo()).toBe(true);
    expect(backToB.history.undo()?.text).toBe("b0\n");
  });

  it("resets undo baseline on external reload or discard instead of replaying old text", () => {
    const key = "cwd::src/external-reset.ts";
    const init = syncEditorHistoryForFile(new EditorHistory(), null, key, "before\n", { start: 0, end: 0 });
    init.history.push({ text: "local edit\n", selectionStart: 4, selectionEnd: 4 }, { forceBreak: true });

    const reloaded = syncEditorHistoryForFile(
      init.history,
      key,
      key,
      "disk reloaded\n",
      { start: 5, end: 5 },
    );
    expect(reloaded.history.canUndo()).toBe(false);
    expect(reloaded.history.current()?.text).toBe("disk reloaded\n");
  });

  it("resets undo baseline when switching back to a file modified externally or discarded while inactive", () => {
    const keyA = "cwd::src/inactive-external-a.ts";
    const keyB = "cwd::src/inactive-external-b.ts";
    const initA = syncEditorHistoryForFile(new EditorHistory(), null, keyA, "v1\n", { start: 0, end: 0 });
    initA.history.push({ text: "v2-local\n", selectionStart: 3, selectionEnd: 6 }, { forceBreak: true });

    const onB = syncEditorHistoryForFile(initA.history, keyA, keyB, "b\n", { start: 0, end: 0 });
    expect(onB.switchedFile).toBe(true);

    // File A was modified externally to v3 while user was viewing B.
    const backAfterExternal = syncEditorHistoryForFile(onB.history, keyB, keyA, "v3-ai\n", { start: 0, end: 0 });
    expect(backAfterExternal.switchedFile).toBe(true);
    expect(backAfterExternal.selection).toBeNull();
    expect(backAfterExternal.history.canUndo()).toBe(false);
    expect(backAfterExternal.history.current()?.text).toBe("v3-ai\n");

    // Remounting from preview after discarding edits must also reset instead of resurrecting stale draft.
    backAfterExternal.history.push({ text: "v4-draft\n", selectionStart: 2, selectionEnd: 2 }, { forceBreak: true });
    const remountedAfterDiscard = syncEditorHistoryForFile(new EditorHistory(), null, keyA, "v3-ai\n", { start: 0, end: 0 });
    expect(remountedAfterDiscard.switchedFile).toBe(true);
    expect(remountedAfterDiscard.selection).toBeNull();
    expect(remountedAfterDiscard.history.canUndo()).toBe(false);
    expect(remountedAfterDiscard.history.current()?.text).toBe("v3-ai\n");
  });

  it("bounds cached per-file histories to a fixed capacity", () => {
    const keys = Array.from({ length: 30 }, (_, i) => `cwd::lru/file-${i}.ts`);
    let lastHist = new EditorHistory();
    for (let i = 0; i < keys.length; i += 1) {
      const res = syncEditorHistoryForFile(lastHist, null, keys[i], `v${i}`, { start: 0, end: 0 });
      res.history.push({ text: `v${i}-dirty`, selectionStart: 0, selectionEnd: 0 }, { forceBreak: true });
      lastHist = res.history;
    }
    const evicted = syncEditorHistoryForFile(lastHist, keys[29], keys[0], `v0`, { start: 0, end: 0 });
    expect(evicted.history.canUndo()).toBe(false);
  });
});

describe("draft-based preview rendering (B05)", () => {
  const noop = () => {};
  const baseProps = {
    loading: false,
    error: null as string | null,
    wrapLines: false,
    markdownPreview: true,
    previewMode: true,
    copiedPath: false,
    onToggleWrap: noop,
    onToggleMarkdownPreview: noop,
    onTogglePreview: noop,
    onCopyPath: noop,
  };

  it("renders unsaved Markdown draft in preview", () => {
    const content = makeContent({ content: "old-saved-markdown-body", language: "markdown" });
    const html = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        ...baseProps,
        selectedPath: content.path,
        fileContent: content,
        draftText: "# Draft title\n\nnew-unsaved-markdown-body",
      }),
    );
    expect(html).toContain("new-unsaved-markdown-body");
    expect(html).not.toContain("old-saved-markdown-body");
  });

  it("renders unsaved HTML draft via isolated srcDoc instead of stale disk previewUrl", () => {
    const content = makeContent({
      path: "page.html",
      name: "page.html",
      language: "html",
      content: "<p>old-html-body</p>",
      previewUrl: "helm-preview://local/page.html",
    });
    const draftHtml = "<p>draft-html-marker</p>";
    const html = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        ...baseProps,
        selectedPath: content.path,
        fileContent: content,
        draftText: draftHtml,
      }),
    );
    expect(html).toContain("draft-html-marker");
    expect(html).not.toContain("helm-preview://local/page.html");
    expect(html).toContain('sandbox="allow-forms allow-popups"');
    expect(html).not.toContain("allow-same-origin");

    const savedHtml = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        ...baseProps,
        selectedPath: content.path,
        fileContent: content,
      }),
    );
    expect(savedHtml).toContain("helm-preview://local/page.html");
  });

  it("renders unsaved CSV draft rows in preview", () => {
    const content = makeContent({
      path: "data.csv",
      name: "data.csv",
      language: "plaintext",
      content: "col\nold-csv-row\n",
    });
    const html = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        ...baseProps,
        selectedPath: content.path,
        fileContent: content,
        draftText: "col\nnew-csv-draft-row\n",
      }),
    );
    expect(html).toContain("new-csv-draft-row");
    expect(html).not.toContain("old-csv-row");
  });

  it("renders unsaved SVG draft and does not fall back to old SVG when draft is invalid", () => {
    const content = makeContent({
      path: "icon.svg",
      name: "icon.svg",
      language: "xml",
      content: '<svg xmlns="http://www.w3.org/2000/svg"><rect id="old-svg-shape" width="4"/></svg>',
    });
    const html = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        ...baseProps,
        selectedPath: content.path,
        fileContent: content,
        draftText: '<svg xmlns="http://www.w3.org/2000/svg"><circle id="draft-svg-circle" r="4"/></svg>',
      }),
    );
    expect(html).toContain("draft-svg-circle");
    expect(html).not.toContain("old-svg-shape");

    const invalidDraftHtml = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        ...baseProps,
        selectedPath: content.path,
        fileContent: content,
        draftText: "<not-valid-svg",
      }),
    );
    expect(invalidDraftHtml).not.toContain("old-svg-shape");
  });
});

describe("selection snapshot and persistence round-trip (B06)", () => {
  it("computes exact offsets and line metadata for CJK and multi-line selections", () => {
    const text = "第一行 abc\nsecond 😀 line\nthird line\n";
    const start = text.indexOf("abc");
    const end = text.indexOf("line", start) + 4;
    const snap = computeEditorSelectionSnapshot(text, start, end);
    expect(snap).not.toBeNull();
    expect(snap!.selectionStartOffset).toBe(start);
    expect(snap!.selectionEndOffset).toBe(end);
    expect(snap!.selectionStartLine).toBe(1);
    expect(snap!.selectionEndLine).toBe(2);
    expect(text.slice(snap!.selectionStartOffset, snap!.selectionEndOffset)).toBe(snap!.selectionText);
    expect(text.slice(snap!.selectionStartOffset, snap!.selectionEndOffset)).toContain("second 😀 line");

    expect(computeEditorSelectionSnapshot(text, start, start)).toBeNull();
  });

  it("preserves and sanitizes selection fields in persisted open file tabs", () => {
    const restored = filterRestorableFileTabs([
      {
        path: "src/a.ts",
        line: 2,
        scrollTop: 120,
        selectionStartLine: 2,
        selectionEndLine: 3,
        selectionText: "selected code",
        selectionStartOffset: 15,
        selectionEndOffset: 28,
      },
      {
        path: "src/b.ts",
        selectionStartOffset: -5,
        selectionEndOffset: 10,
      },
    ]);
    expect(restored[0]).toMatchObject({
      path: "src/a.ts",
      selectionStartLine: 2,
      selectionEndLine: 3,
      selectionText: "selected code",
      selectionStartOffset: 15,
      selectionEndOffset: 28,
    });
    expect(restored[1].selectionStartOffset).toBeUndefined();
    expect(restored[1].selectionEndOffset).toBeUndefined();
  });
});

describe("blame alignment with unsaved edits (B07)", () => {
  const ranges: GitBlameRange[] = [
    blameRange(1, "alice", "a".repeat(40), 1_700_000_000),
    blameRange(2, "bob", "b".repeat(40), 1_700_100_000),
    blameRange(3, "carol", "c".repeat(40), 1_700_200_000),
  ];
  const baseLines = ["alpha", "beta", "gamma"];

  it("marks inserted first line uncommitted and keeps original authors on shifted lines", () => {
    const baseMap = buildBlameLineMap(ranges, baseLines.length);
    const currentLines = ["brand new line", ...baseLines];
    const aligned = alignBlameLineMap(baseLines, currentLines, baseMap);

    expect(aligned).toHaveLength(4);
    expect(aligned[0]?.committed).toBe(false);
    expect(aligned[0]?.heatLevel).toBe(-1);
    expect(aligned[0]?.range.startLine).toBe(1);
    expect(aligned[1]?.authorLabel).toBe("alice");
    expect(aligned[2]?.authorLabel).toBe("bob");
    expect(aligned[3]?.authorLabel).toBe("carol");
  });

  it("keeps authors aligned after middle insertion, deletion and modification", () => {
    const baseMap = buildBlameLineMap(ranges, baseLines.length);

    const insertedMid = alignBlameLineMap(baseLines, ["alpha", "inserted", "beta", "gamma"], baseMap);
    expect(insertedMid[0]?.authorLabel).toBe("alice");
    expect(insertedMid[1]?.committed).toBe(false);
    expect(insertedMid[2]?.authorLabel).toBe("bob");
    expect(insertedMid[3]?.authorLabel).toBe("carol");

    const deletedFirst = alignBlameLineMap(baseLines, ["beta", "gamma"], baseMap);
    expect(deletedFirst[0]?.authorLabel).toBe("bob");
    expect(deletedFirst[1]?.authorLabel).toBe("carol");

    const modifiedFirst = alignBlameLineMap(baseLines, ["alpha modified", "beta", "gamma"], baseMap);
    expect(modifiedFirst[0]?.committed).toBe(false);
    expect(modifiedFirst[0]?.range.startLine).toBe(1);
    expect(modifiedFirst[1]?.authorLabel).toBe("bob");
    expect(modifiedFirst[2]?.authorLabel).toBe("carol");
  });
});

  it("satisfies content-equality and monotonicity invariants across randomized duplicate-heavy edits", () => {
    let seed = 987654321;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const alphabet = Array.from({ length: 8 }, (_, i) => `line-${i}`);

    for (let trial = 0; trial < 400; trial += 1) {
      const baseLines = Array.from({ length: Math.floor(rand() * 40) }, () =>
        alphabet[Math.floor(rand() * alphabet.length)],
      );
      const currentLines = baseLines.slice();
      const ops = Math.floor(rand() * 7);
      for (let op = 0; op < ops; op += 1) {
        const kind = Math.floor(rand() * 3);
        const pos = currentLines.length === 0 ? 0 : Math.floor(rand() * currentLines.length);
        const value = alphabet[Math.floor(rand() * alphabet.length)];
        if (kind === 0 || currentLines.length === 0) currentLines.splice(pos, 0, value);
        else if (kind === 1) currentLines.splice(pos, 1);
        else currentLines[pos] = value;
      }

      const baseEntries = baseLines.map((_, i) => ({
        range: { startLine: i + 1, lineCount: 1, author: `u${i}`, authorTime: 1000 + i, hash: `h${i}`, summary: "" },
        committed: true,
        dateLabel: "",
        authorLabel: `u${i}`,
        heatLevel: 2,
      }));
      const aligned = alignBlameLineMap(baseLines, currentLines, baseEntries);
      expect(aligned).toHaveLength(currentLines.length);

      let lastBaseIdx = -1;
      for (let j = 0; j < aligned.length; j += 1) {
        const entry = aligned[j];
        if (entry?.committed) {
          const baseIdx = Number(entry.range.hash.slice(1));
          expect(Number.isInteger(baseIdx)).toBe(true);
          expect(baseLines[baseIdx]).toBe(currentLines[j]);
          expect(baseIdx).toBeGreaterThan(lastBaseIdx);
          lastBaseIdx = baseIdx;
        } else {
          expect(entry).not.toBeNull();
          expect(entry!.range.startLine).toBe(j + 1);
          expect(entry!.heatLevel).toBe(-1);
        }
      }
    }
  });

describe("CSV/TSV resource bounds and tree sort caching", () => {
  it("caps rendered columns and total cells on extreme-width CSV input", () => {
    const wideRow = Array.from({ length: 5001 }, (_, i) => `c${i}`).join(",");
    const shortRows = Array.from({ length: 999 }, () => "short").join("\n");
    const csv = `${wideRow}\n${shortRows}\n`;

    const parsed = parseDelimitedTable(csv, ",");
    expect(parsed.columnCount).toBeLessThanOrEqual(DEFAULT_MAX_TABLE_COLUMNS);
    expect(parsed.columnCount + parsed.rows.length * parsed.columnCount).toBeLessThanOrEqual(
      DEFAULT_MAX_TABLE_CELLS,
    );
    expect(parsed.columnsTruncated).toBe(true);
    expect(parsed.truncated).toBe(true);
    expect(parsed.rows.length).toBeGreaterThan(0);

    const normal = parseDelimitedTable("a,b,c\n1,2,3\n", ",");
    expect(normal.columnCount).toBe(3);
    expect(normal.totalColumns).toBe(3);
    expect(normal.columnsTruncated).toBe(false);
    expect(normal.truncated).toBe(false);
  });

  it("caps wide TSV lines without materializing all columns and respects total cell budget", () => {
    const wideLine = Array.from({ length: 4000 }, (_, i) => `v${i}`).join("\t");
    const body = Array.from({ length: 2000 }, () => "x").join("\n");
    const tsv = `${wideLine}\n${body}\n`;

    const parsed = parseDelimitedTable(tsv, "\t");
    expect(parsed.columnCount).toBeLessThanOrEqual(DEFAULT_MAX_TABLE_COLUMNS);
    expect(parsed.columnCount + parsed.rows.length * parsed.columnCount).toBeLessThanOrEqual(
      DEFAULT_MAX_TABLE_CELLS,
    );
    expect(parsed.truncated).toBe(true);
    expect(parsed.columnsTruncated).toBe(true);

    const cellBudgetCsv = Array.from({ length: 1000 }, (_, r) =>
      Array.from({ length: 50 }, (_, c) => `${r}-${c}`).join(","),
    ).join("\n");
    const budgeted = parseDelimitedTable(cellBudgetCsv, ",", 1000);
    expect(budgeted.rows.length).toBeLessThan(1000);
    expect(budgeted.columnCount + budgeted.rows.length * budgeted.columnCount).toBeLessThanOrEqual(
      DEFAULT_MAX_TABLE_CELLS,
    );
    expect(budgeted.truncated).toBe(true);

    // Few rows but >100 columns must still set truncated=true so the banner and View Source button show.
    const wideOnlyHeader = Array.from({ length: 180 }, (_, i) => `c${i}`).join(",");
    const wideOnlyRows = Array.from({ length: 5 }, (_, r) =>
      Array.from({ length: 180 }, (_, c) => `${r}:${c}`).join(","),
    ).join("\n");
    const wideOnlyCsv = `${wideOnlyHeader}\n${wideOnlyRows}\n`;
    const wideOnly = parseDelimitedTable(wideOnlyCsv, ",");
    expect(wideOnly.rows.length).toBe(5);
    expect(wideOnly.columnCount).toBe(DEFAULT_MAX_TABLE_COLUMNS);
    expect(wideOnly.totalColumns).toBe(180);
    expect(wideOnly.columnsTruncated).toBe(true);
    expect(wideOnly.truncated).toBe(true);

    const html = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        loading: false,
        error: null,
        wrapLines: false,
        markdownPreview: true,
        previewMode: true,
        copiedPath: false,
        onToggleWrap: () => {},
        onToggleMarkdownPreview: () => {},
        onTogglePreview: () => {},
        onCopyPath: () => {},
        selectedPath: "wide.csv",
        fileContent: makeContent({
          path: "wide.csv",
          name: "wide.csv",
          language: "plaintext",
          content: wideOnlyCsv,
        }),
      }),
    );
    expect(html).toContain("100/180");
    expect(html).toContain("查看源码");
  });

  it("caches sorted directory arrays per input reference and sort direction", () => {
    const entries: WorkspaceFileEntry[] = [
      makeEntry("file10.ts", "file10.ts"),
      makeEntry("file2.ts", "file2.ts"),
      makeEntry("src", "src", true),
    ];
    const asc1 = sortWorkspaceEntries(entries, "asc");
    const asc2 = sortWorkspaceEntries(entries, "asc");
    const desc = sortWorkspaceEntries(entries, "desc");
    const asc3 = sortWorkspaceEntries(entries, "asc");

    expect(asc1).toBe(asc2);
    expect(asc1).toBe(asc3);
    expect(desc).not.toBe(asc1);
    expect(asc1.map((e) => e.name)).toEqual(["src", "file2.ts", "file10.ts"]);
    expect(desc.map((e) => e.name)).toEqual(["src", "file10.ts", "file2.ts"]);
    expect(entries[0].name).toBe("file10.ts");
  });

  it("selects only uncached reveal ancestor directories to read", () => {
    const ancestors = ["a", "a/b", "a/b/c/d"];
    const first = uncachedRevealDirs(ancestors, {}, false);
    expect(first).toEqual(["", "a", "a/b", "a/b/c/d"]);

    const partialDirEntries: Record<string, WorkspaceFileEntry[]> = {};
    for (const dir of first) partialDirEntries[dir] = [];
    expect(uncachedRevealDirs(ancestors, partialDirEntries, false)).toEqual([]);

    const withMore = uncachedRevealDirs(
      [...ancestors, "a/b/c/d/e"],
      partialDirEntries,
      false,
    );
    expect(withMore).toEqual(["a/b/c/d/e"]);
    expect(uncachedRevealDirs(ancestors, {}, true)).toEqual(["a", "a/b", "a/b/c/d"]);
  });
});

describe("stable queue identity for editing targets (B10 pure model)", () => {
  it("reconciles by id instead of text and drops editing when target leaves queue", () => {
    const editing = { index: 0, original: "", id: "q-a" };
    const moved = reconcileEditingQueueIndex(editing, ["", ""], ["q-b", "q-a"]);
    expect(moved?.index).toBe(1);
    expect(moved?.id).toBe("q-a");

    const removed = reconcileEditingQueueIndex(editing, [""], ["q-b"]);
    expect(removed).toBeNull();
  });

  it("resolves queue item index by expected id without guessing on missing ids", () => {
    const ids = ["q-b", "q-c"];
    expect(resolveQueuedItemIndex(2, ids, 1, "q-b")).toBe(0);
    expect(resolveQueuedItemIndex(2, ids, 0, "q-c")).toBe(1);
    expect(resolveQueuedItemIndex(2, ids, 0, "gone-id")).toBe(-1);
    expect(resolveQueuedItemIndex(2, ids, 1)).toBe(1);
    expect(resolveQueuedItemIndex(2, ids, 5)).toBe(-1);
  });
});

describe("smooth file switching, frame-0 scroll computation, and Go to Line", () => {
  it("parses line and line:col Go-to-Line inputs with clamping", () => {
    expect(parseGoToLineInput("42", 200)).toEqual({ line: 42 });
    expect(parseGoToLineInput(":42", 200)).toEqual({ line: 42 });
    expect(parseGoToLineInput("42:10", 200)).toEqual({ line: 42, col: 9 });
    expect(parseGoToLineInput("42,1", 200)).toEqual({ line: 42, col: 0 });
    expect(parseGoToLineInput("9999", 200)).toEqual({ line: 200 });
    expect(parseGoToLineInput("0", 200)).toBeNull();
    expect(parseGoToLineInput("abc", 200)).toBeNull();
    expect(parseGoToLineInput("10", 0)).toBeNull();
  });

  it("computes effective initial scrollTop on frame 0 for history restore, Cmd+Click jump, and fresh file switch", () => {
    const base = {
      filePath: "src/b.ts",
      selectedPath: "src/b.ts",
      prevRenderedPath: "src/a.ts",
      codeScrollTop: 6400,
      wrapLines: false,
      totalLines: 1000,
      rowHeight: 22,
      viewportHeight: 440,
      pendingHistoryRestore: null,
      lastHistoryRestoreSeq: 0,
      highlightLines: null,
      lastConsumedHighlight: null,
    };

    // Fresh unseen file switch resets synchronously to 0 instead of reusing previous file's 6400px scrollTop
    expect(resolveEffectiveCodeScrollTop(base)).toBe(0);

    // Normal switch back to a previously viewed file restores savedScrollTop fallback on frame 0
    expect(
      resolveEffectiveCodeScrollTop({
        ...base,
        savedScrollTop: 4820,
      }),
    ).toBe(4820);

    // Tab switch / history restore takes precedence over savedScrollTop fallback
    expect(
      resolveEffectiveCodeScrollTop({
        ...base,
        savedScrollTop: 4820,
        pendingHistoryRestore: { path: "src/b.ts", scrollTop: 3120, seq: 5 },
      }),
    ).toBe(3120);

    // Cross-file Cmd+Click line jump takes precedence over savedScrollTop and centers target line 500 on frame 0
    const jumpTop = resolveEffectiveCodeScrollTop({
      ...base,
      savedScrollTop: 4820,
      highlightLines: { start: 500, end: 500, seq: 9, flash: true },
    });
    expect(jumpTop).toBeGreaterThan(10_500);
    expect(jumpTop).toBeLessThan(11_100);

    // While previous file stays mounted during an uncached IPC transition, keep previous file's scrollTop steady
    expect(
      resolveEffectiveCodeScrollTop({
        ...base,
        filePath: "src/a.ts",
        selectedPath: "src/b.ts",
        prevRenderedPath: "src/a.ts",
        highlightLines: { start: 500, end: 500, seq: 9, flash: true },
      }),
    ).toBe(6400);
  });

  it("clears the active sticky scroll overlay height when revealing caret rows near the top edge", () => {
    // With 3 sticky scope rows (60px) + half-row buffer (11px) = 71px top margin,
    // a caret at y=40px (underneath sticky headers) must scroll upward by -31px.
    expect(
      computeVerticalRevealDelta({ y: 40, rowHeight: 22, clientHeight: 400, stickyCount: 3 }),
    ).toBe(-31);
    // Row safely below sticky overlay needs no adjustment.
    expect(
      computeVerticalRevealDelta({ y: 90, rowHeight: 22, clientHeight: 400, stickyCount: 3 }),
    ).toBe(0);
    // With 0 sticky rows, normal 2-row top margin (44px) applies.
    expect(
      computeVerticalRevealDelta({ y: 40, rowHeight: 22, clientHeight: 400, stickyCount: 0 }),
    ).toBe(-4);
    // Near bottom edge still scrolls down using base bottom margin (44px).
    expect(
      computeVerticalRevealDelta({ y: 360, rowHeight: 22, clientHeight: 400, stickyCount: 3 }),
    ).toBe(26);
  });

  it("never hijacks shortcuts from outside textareas/inputs or user-remapped global shortcuts", () => {
    // Chat Composer or Commit Message textarea outside viewer -> blocked for all shortcut kinds
    for (const kind of ["nav-history", "find-step", "go-to-line"] as const) {
      expect(
        shouldHandleFileViewerShortcut({
          kind,
          insideViewer: false,
          inViewerInput: false,
          outsideEditable: true,
          findScopeIsFiles: true,
          matchesGlobalShortcut: false,
        }),
      ).toBe(false);
    }

    // User-remapped global shortcut always takes precedence
    expect(
      shouldHandleFileViewerShortcut({
        kind: "go-to-line",
        insideViewer: true,
        inViewerInput: false,
        outsideEditable: false,
        findScopeIsFiles: true,
        matchesGlobalShortcut: true,
      }),
    ).toBe(false);

    // Inside viewer Find/Go-to-Line <input>: block nav-history, allow find-step
    expect(
      shouldHandleFileViewerShortcut({
        kind: "nav-history",
        insideViewer: true,
        inViewerInput: true,
        outsideEditable: false,
        findScopeIsFiles: true,
        matchesGlobalShortcut: false,
      }),
    ).toBe(false);
    expect(
      shouldHandleFileViewerShortcut({
        kind: "find-step",
        insideViewer: true,
        inViewerInput: true,
        outsideEditable: false,
        findScopeIsFiles: true,
        matchesGlobalShortcut: false,
      }),
    ).toBe(true);

    // Focused inside code editor textarea -> nav-history and go-to-line both allowed
    expect(
      shouldHandleFileViewerShortcut({
        kind: "nav-history",
        insideViewer: true,
        inViewerInput: false,
        outsideEditable: false,
        findScopeIsFiles: true,
        matchesGlobalShortcut: false,
      }),
    ).toBe(true);

    // Focus in another non-editable pane (e.g. Chat list) -> blocked when scope isn't files
    expect(
      shouldHandleFileViewerShortcut({
        kind: "nav-history",
        insideViewer: false,
        inViewerInput: false,
        outsideEditable: false,
        findScopeIsFiles: false,
        matchesGlobalShortcut: false,
      }),
    ).toBe(false);
  });

  it("keeps outgoing SVG/CSV/HTML preview isolated from incoming file draftText while transitioning", () => {
    const csvFile: WorkspaceFileContent = {
      path: "data/old.csv",
      name: "old.csv",
      size: 32,
      isBinary: false,
      isImage: false,
      truncated: false,
      content: "col\noutgoing-csv-row\n",
      mediaType: null,
      imageData: null,
      language: "plaintext",
      stamp: "s-csv",
    };

    const html = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        selectedPath: "data/new.csv",
        fileContent: csvFile,
        draftText: "col\nincoming-unrelated-draft\n",
        loading: true,
        error: null,
        wrapLines: false,
        markdownPreview: true,
        previewMode: true,
        copiedPath: false,
        onToggleWrap: () => {},
        onToggleMarkdownPreview: () => {},
        onCopyPath: () => {},
      }),
    );
    expect(html).toContain("outgoing-csv-row");
    expect(html).not.toContain("incoming-unrelated-draft");
  });

  it("keeps code surface mounted without blank flash during uncached file transitions and isolates incoming jump highlight", () => {
    const fileA: WorkspaceFileContent = {
      path: "src/alpha.ts",
      name: "alpha.ts",
      size: 64,
      isBinary: false,
      isImage: false,
      truncated: false,
      content: "export const alpha = 1;\nexport const beta = 2;\n",
      mediaType: null,
      imageData: null,
      language: "typescript",
      stamp: "s-a",
    };

    const html = renderToStaticMarkup(
      createElement(FileViewerPanel, {
        selectedPath: "src/beta.ts",
        fileContent: fileA,
        loading: true,
        error: null,
        wrapLines: false,
        markdownPreview: false,
        copiedPath: false,
        highlightLines: { start: 2, end: 2, seq: 7, flash: true },
        onToggleWrap: () => {},
        onToggleMarkdownPreview: () => {},
        onCopyPath: () => {},
      }),
    );

    // Header already reflects destination file while keeping the previous code surface steady (no blank spinner)
    expect(html).toContain("beta.ts");
    expect(html).not.toContain("正在读取文件…");
    expect(html).toContain("file-viewer-loading-bar");
    expect(html).toContain("code-viewer-pre");
    // Incoming file's jump highlight must not leak onto the outgoing file
    expect(html).not.toContain("code-jump-target-flash");
    // Status bar exposes interactive borderless Go to Line trigger
    expect(html).toContain('aria-label="跳转到行"');
    expect(html).toContain("code-status-action");
  });
});
