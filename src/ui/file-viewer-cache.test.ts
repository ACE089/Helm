import { describe, expect, it } from "vitest";
import type { WorkspaceFileContent } from "../bridge/types";
import {
  DEFAULT_MAX_CACHED_BYTES,
  DEFAULT_MAX_CACHED_FILES,
  FileViewStateStore,
  FileViewerCache,
  MAX_LARGE_HIGHLIGHTED_FILES,
  computeMaxLineChars,
  estimateEntryBytes,
  prepareCachedFileText,
  resolveCachedHighlightedLines,
} from "./file-viewer-cache";

function makeTextFile(path: string, text: string, stamp = "s1"): WorkspaceFileContent {
  return {
    path,
    name: path.split("/").pop() ?? path,
    size: text.length,
    isBinary: false,
    isImage: false,
    truncated: false,
    content: text,
    mediaType: null,
    imageData: null,
    language: "typescript",
    stamp,
  };
}

describe("file-viewer-cache", () => {
  it("computes max line display chars expanding tabs to 4 spaces and CJK to 2 columns", () => {
    expect(computeMaxLineChars([])).toBe(0);
    expect(computeMaxLineChars(["", "abc", "12345"])).toBe(5);
    expect(computeMaxLineChars(["\t\tabc", "1234567890"])).toBe(11);
    expect(computeMaxLineChars(["a\tb"])).toBe(6);
    expect(computeMaxLineChars(["-- 注释文本", "short"])).toBe(11);
  });

  it("estimates entry byte footprint from content, imageData, and highlighted lines", () => {
    const file = makeTextFile("src/demo.ts", "hello");
    expect(estimateEntryBytes(file, null)).toBe(256 + 10);
    expect(estimateEntryBytes(file, ["<span>hello</span>"])).toBe(256 + 10 + 32 + 18 * 2);
    expect(estimateEntryBytes(file, null, ["hello"])).toBe(256 + 10 + 32 + 10);
  });

  it("exports expected default limits", () => {
    expect(DEFAULT_MAX_CACHED_FILES).toBe(10);
    expect(DEFAULT_MAX_CACHED_BYTES).toBe(Math.floor(3.5 * 1024 * 1024));
    expect(MAX_LARGE_HIGHLIGHTED_FILES).toBe(2);
  });

  it("counts split-line storage and array slots before retaining a short-line file", () => {
    const cache = new FileViewerCache({ maxBytes: 4000 });
    const lines = Array.from({ length: 200 }, () => "x");
    const content = makeTextFile("src/short-lines.ts", lines.join("\n"));
    expect(estimateEntryBytes(content, null)).toBeLessThan(4000);
    expect(estimateEntryBytes(content, null, lines)).toBeGreaterThan(4000);
    cache.set("/workspace", content.path, {
      stamp: "s1", content, lines, maxLineChars: 1,
      highlightedLines: null, highlightedComplete: false,
    });
    expect(cache.stats()).toEqual({ count: 0, bytes: 0 });
  });

  it("evicts least recently used entries when maxFiles is exceeded", () => {
    const cache = new FileViewerCache({ maxFiles: 2, maxBytes: 100_000 });
    const f1 = makeTextFile("src/a.ts", "const a = 1;");
    const f2 = makeTextFile("src/b.ts", "const b = 2;");
    const f3 = makeTextFile("src/c.ts", "const c = 3;");

    cache.set("/workspace/demo", "src/a.ts", {
      stamp: "1",
      content: f1,
      lines: [f1.content!],
      maxLineChars: 12,
      highlightedLines: null,
      highlightedComplete: false,
    });
    cache.set("/workspace/demo", "src/b.ts", {
      stamp: "1",
      content: f2,
      lines: [f2.content!],
      maxLineChars: 12,
      highlightedLines: null,
      highlightedComplete: false,
    });

    // Touch a.ts so b.ts becomes the oldest
    expect(cache.get("/workspace/demo", "src/a.ts")?.path).toBe("src/a.ts");

    cache.set("/workspace/demo", "src/c.ts", {
      stamp: "1",
      content: f3,
      lines: [f3.content!],
      maxLineChars: 12,
      highlightedLines: null,
      highlightedComplete: false,
    });

    expect(cache.stats().count).toBe(2);
    expect(cache.get("/workspace/demo", "src/b.ts")).toBeUndefined();
    expect(cache.get("/workspace/demo", "src/a.ts")).toBeDefined();
    expect(cache.get("/workspace/demo", "src/c.ts")).toBeDefined();
  });

  it("enforces maxBytes budget and skips single entries exceeding 85% of maxBytes", () => {
    const cache = new FileViewerCache({ maxFiles: 10, maxBytes: 4000 });
    const small1 = makeTextFile("src/one.ts", "x".repeat(350));
    const small2 = makeTextFile("src/two.ts", "y".repeat(350));
    const small3 = makeTextFile("src/three.ts", "z".repeat(350));
    const huge = makeTextFile("src/huge.ts", "h".repeat(1600));
    const smallBytes = estimateEntryBytes(small1, null, [small1.content!]);

    cache.set("/workspace/demo", small1.path, {
      stamp: "1",
      content: small1,
      lines: [small1.content!],
      maxLineChars: 700,
      highlightedLines: null,
      highlightedComplete: false,
    });
    cache.set("/workspace/demo", small2.path, {
      stamp: "1",
      content: small2,
      lines: [small2.content!],
      maxLineChars: 700,
      highlightedLines: null,
      highlightedComplete: false,
    });
    expect(cache.stats()).toEqual({ count: 2, bytes: smallBytes * 2 });

    // Oversized entry is skipped without evicting existing entries
    cache.set("/workspace/demo", huge.path, {
      stamp: "1",
      content: huge,
      lines: [huge.content!],
      maxLineChars: 1200,
      highlightedLines: null,
      highlightedComplete: false,
    });
    expect(cache.get("/workspace/demo", huge.path)).toBeUndefined();
    expect(cache.stats()).toEqual({ count: 2, bytes: smallBytes * 2 });

    // Inserting third normal entry evicts oldest to stay within 4000 bytes
    cache.set("/workspace/demo", small3.path, {
      stamp: "1",
      content: small3,
      lines: [small3.content!],
      maxLineChars: 700,
      highlightedLines: null,
      highlightedComplete: false,
    });
    expect(cache.stats().bytes).toBeLessThanOrEqual(4000);
    expect(cache.get("/workspace/demo", small1.path)).toBeUndefined();
    expect(cache.get("/workspace/demo", small2.path)).toBeDefined();
    expect(cache.get("/workspace/demo", small3.path)).toBeDefined();
  });

  it("never caches inline image blobs larger than 1 MB", () => {
    const cache = new FileViewerCache({ maxFiles: 10, maxBytes: 8 * 1024 * 1024 });
    const bigImg: WorkspaceFileContent = {
      path: "assets/banner.png",
      name: "banner.png",
      size: 600_000,
      isBinary: true,
      isImage: true,
      truncated: false,
      content: null,
      mediaType: "image/png",
      imageData: "A".repeat(600_000), // 1.2 MB UTF-16 > 1 MB cap
      language: null,
      stamp: "img1",
    };

    cache.set("/workspace/demo", bigImg.path, {
      stamp: "img1",
      content: bigImg,
      lines: [],
      maxLineChars: 0,
      highlightedLines: null,
      highlightedComplete: false,
    });
    expect(cache.stats()).toEqual({ count: 0, bytes: 0 });
  });

  it("updates highlightedLines in-place only on matching stamp and re-enforces byte budget", () => {
    const cache = new FileViewerCache({ maxFiles: 10, maxBytes: 4000 });
    const f1 = makeTextFile("src/a.ts", "a".repeat(250), "v1");
    const f2 = makeTextFile("src/b.ts", "b".repeat(250), "v1");
    const f3 = makeTextFile("src/c.ts", "c".repeat(250), "v1");

    for (const f of [f1, f2, f3]) {
      cache.set("/workspace/demo", f.path, {
        stamp: "v1",
        content: f,
        lines: [f.content!],
        maxLineChars: 500,
        highlightedLines: null,
        highlightedComplete: false,
      });
    }

    // Mismatched stamp is ignored
    cache.updateHighlightedLines("/workspace/demo", "src/c.ts", "stale", ["<span>c</span>"], true);
    expect(cache.get("/workspace/demo", "src/c.ts")?.highlightedLines).toBeNull();

    // Matching stamp updates in-place and triggers eviction of oldest entry (a.ts) to fit 4000 bytes
    const hl = ["<span>" + "c".repeat(300) + "</span>"];
    cache.updateHighlightedLines("/workspace/demo", "src/c.ts", "v1", hl, true);

    expect(cache.stats().bytes).toBeLessThanOrEqual(4000);
    expect(cache.get("/workspace/demo", "src/a.ts")).toBeUndefined();
    const updated = cache.get("/workspace/demo", "src/c.ts");
    expect(updated?.highlightedLines).toEqual(hl);
    expect(updated?.highlightedComplete).toBe(true);

    // If highlight growth exceeds 85% of maxBytes, degrades gracefully to unhighlighted cached content
    cache.updateHighlightedLines(
      "/workspace/demo",
      "src/c.ts",
      "v1",
      ["<span>" + "c".repeat(1100) + "</span>"],
      true,
    );
    const degraded = cache.get("/workspace/demo", "src/c.ts");
    expect(degraded).toBeDefined();
    expect(degraded?.content.content).toBe(f3.content);
    expect(degraded?.highlightedLines).toBeNull();
    expect(degraded?.highlightedComplete).toBe(false);
    expect(degraded?.estimatedBytes).toBe(estimateEntryBytes(f3, null, [f3.content!]));
    expect(cache.stats()).toEqual({ count: 2, bytes: estimateEntryBytes(f3, null, [f3.content!]) * 2 });
  });

  it("keeps a medium Java file with full highlighted HTML cached under the default 3.5 MB budget", () => {
    const cache = new FileViewerCache();
    const lineCount = 3000;
    const rawLine = "    public static final String VALUE = computeValue(input, context);";
    const lines = Array.from({ length: lineCount }, () => rawLine);
    const text = lines.join("\n");
    const highlightedLines = Array.from(
      { length: lineCount },
      () =>
        '    <span class="hljs-keyword">public</span> <span class="hljs-keyword">static</span> <span class="hljs-keyword">final</span> <span class="hljs-type">String</span> <span class="hl-const">VALUE</span> = <span class="hl-method">computeValue</span>(input, context);',
    );
    const javaFile: WorkspaceFileContent = {
      ...makeTextFile("src/main/java/com/example/LargeService.java", text, "java-v1"),
      language: "java",
    };

    cache.set("/workspace/demo", javaFile.path, {
      stamp: "java-v1",
      content: javaFile,
      lines,
      maxLineChars: rawLine.length,
      highlightedLines: null,
      highlightedComplete: false,
    });
    cache.updateHighlightedLines("/workspace/demo", javaFile.path, "java-v1", highlightedLines, true);

    const cached = cache.get("/workspace/demo", javaFile.path);
    expect(cached).toBeDefined();
    expect(cached?.highlightedLines).toEqual(highlightedLines);
    expect(cached?.highlightedComplete).toBe(true);
    expect(cache.stats().bytes).toBeLessThanOrEqual(DEFAULT_MAX_CACHED_BYTES);
  });

  it("strips highlights from the oldest large file when a 3rd large highlighted file is added while keeping content and lines cached", () => {
    const cache = new FileViewerCache();
    const cwd = "/path/to/repo";
    const makeLargeEntry = (path: string) => {
      const lineCount = 700; // > 600 lines threshold
      const rawLine = "    public String compute(int value) { return String.valueOf(value); }";
      const lines = Array.from({ length: lineCount }, () => rawLine);
      const text = lines.join("\n");
      const highlightedLines = Array.from(
        { length: lineCount },
        () =>
          '    <span class="hljs-keyword">public</span> <span class="hljs-type">String</span> compute(<span class="hljs-type">int</span> value) { <span class="hljs-keyword">return</span> String.valueOf(value); }',
      );
      const file = makeTextFile(path, text, "v1");
      return { file, lines, highlightedLines };
    };

    const small = makeTextFile("src/small.ts", "export const x = 1;\n", "v1");
    const smallHl = ['<span class="hljs-keyword">export</span> const x = 1;'];
    cache.set(cwd, small.path, {
      stamp: "v1",
      content: small,
      lines: [small.content!],
      maxLineChars: 20,
      highlightedLines: smallHl,
      highlightedComplete: true,
    });

    const large1 = makeLargeEntry("src/LargeA.java");
    const large2 = makeLargeEntry("src/LargeB.java");
    const large3 = makeLargeEntry("src/LargeC.java");

    for (const item of [large1, large2]) {
      cache.set(cwd, item.file.path, {
        stamp: "v1",
        content: item.file,
        lines: item.lines,
        maxLineChars: item.lines[0].length,
        highlightedLines: item.highlightedLines,
        highlightedComplete: true,
      });
    }

    const bytesWithTwoLarge = cache.stats().bytes;
    const large1BaseBytes = estimateEntryBytes(large1.file, null, large1.lines);
    const large1FullBytes = estimateEntryBytes(large1.file, large1.highlightedLines, large1.lines);
    const large3FullBytes = estimateEntryBytes(large3.file, large3.highlightedLines, large3.lines);
    const expectedSavedBytes = large1FullBytes - large1BaseBytes;
    expect(expectedSavedBytes).toBeGreaterThan(0);

    // Adding a 3rd large highlighted file strips highlights from large1 (oldest large)
    // while keeping large1's content + lines cached and preserving small.ts highlights.
    cache.set(cwd, large3.file.path, {
      stamp: "v1",
      content: large3.file,
      lines: large3.lines,
      maxLineChars: large3.lines[0].length,
      highlightedLines: large3.highlightedLines,
      highlightedComplete: true,
    });

    expect(cache.stats().count).toBe(4);
    expect(cache.stats().bytes).toBe(bytesWithTwoLarge + large3FullBytes - expectedSavedBytes);

    const entry1 = cache.get(cwd, large1.file.path);
    expect(entry1).toBeDefined();
    expect(entry1?.content.content).toBe(large1.file.content);
    expect(entry1?.lines).toEqual(large1.lines);
    expect(entry1?.highlightedLines).toBeNull();
    expect(entry1?.highlightedComplete).toBe(false);
    expect(entry1?.estimatedBytes).toBe(large1BaseBytes);

    expect(cache.get(cwd, large2.file.path)?.highlightedLines).toEqual(large2.highlightedLines);
    expect(cache.get(cwd, large3.file.path)?.highlightedLines).toEqual(large3.highlightedLines);
    expect(cache.get(cwd, small.path)?.highlightedLines).toEqual(smallHl);
  });

  it("strips background highlights before evicting entries when maxBytes is exceeded", () => {
    const cache = new FileViewerCache({ maxFiles: 10, maxBytes: 6000 });
    const cwd = "/path/to/repo";
    const f1 = makeTextFile("src/a.ts", "a".repeat(300), "v1");
    const f2 = makeTextFile("src/b.ts", "b".repeat(300), "v1");
    const f3 = makeTextFile("src/c.ts", "c".repeat(300), "v1");
    const hl1 = ["<span>" + "a".repeat(700) + "</span>"];
    const hl2 = ["<span>" + "b".repeat(700) + "</span>"];
    const hl3 = ["<span>" + "c".repeat(700) + "</span>"];

    cache.set(cwd, f1.path, {
      stamp: "v1",
      content: f1,
      lines: [f1.content!],
      maxLineChars: 300,
      highlightedLines: hl1,
      highlightedComplete: true,
    });
    cache.set(cwd, f2.path, {
      stamp: "v1",
      content: f2,
      lines: [f2.content!],
      maxLineChars: 300,
      highlightedLines: hl2,
      highlightedComplete: true,
    });
    cache.set(cwd, f3.path, {
      stamp: "v1",
      content: f3,
      lines: [f3.content!],
      maxLineChars: 300,
      highlightedLines: hl3,
      highlightedComplete: true,
    });

    // All 3 files stay cached (no eviction needed once background highlights are stripped)
    expect(cache.stats().count).toBe(3);
    expect(cache.stats().bytes).toBeLessThanOrEqual(6000);
    expect(cache.get(cwd, f1.path)?.highlightedLines).toBeNull();
    expect(cache.get(cwd, f1.path)?.content.content).toBe(f1.content);
    expect(cache.get(cwd, f2.path)?.highlightedLines).toBeNull();
    expect(cache.get(cwd, f2.path)?.content.content).toBe(f2.content);
    expect(cache.get(cwd, f3.path)?.highlightedLines).toEqual(hl3);
  });

  it("trimBackgroundHighlights preserves the active file and small files while trimming background large files", () => {
    const cache = new FileViewerCache();
    const cwd = "/path/to/repo";

    // Large by char count (> 48_000 chars even with few lines)
    const bigByCharsText = "x".repeat(50_000);
    const bigByChars = makeTextFile("src/BigChars.java", bigByCharsText, "v1");
    const bigByCharsHl = [`<span class="hljs-string">${"x".repeat(50_000)}</span>`];

    // Large by line count (> 600 lines)
    const bigByLinesArr = Array.from({ length: 650 }, () => "int n = 1;");
    const bigByLines = makeTextFile("src/BigLines.java", bigByLinesArr.join("\n"), "v1");
    const bigByLinesHl = Array.from(
      { length: 650 },
      () => '<span class="hljs-type">int</span> n = <span class="hljs-number">1</span>;',
    );

    const small = makeTextFile("src/Small.ts", "const ok = true;", "v1");
    const smallHl = ['<span class="hljs-keyword">const</span> ok = true;'];

    cache.set(cwd, bigByChars.path, {
      stamp: "v1",
      content: bigByChars,
      lines: [bigByCharsText],
      maxLineChars: 50_000,
      highlightedLines: bigByCharsHl,
      highlightedComplete: true,
    });
    cache.set(cwd, bigByLines.path, {
      stamp: "v1",
      content: bigByLines,
      lines: bigByLinesArr,
      maxLineChars: 10,
      highlightedLines: bigByLinesHl,
      highlightedComplete: true,
    });
    cache.set(cwd, small.path, {
      stamp: "v1",
      content: small,
      lines: [small.content!],
      maxLineChars: 16,
      highlightedLines: smallHl,
      highlightedComplete: true,
    });

    const bytesBefore = cache.stats().bytes;
    const expectedDrop =
      estimateEntryBytes(bigByLines, bigByLinesHl) - estimateEntryBytes(bigByLines, null);

    // Protect bigByChars (even though it is older than bigByLines)
    cache.trimBackgroundHighlights(cwd, bigByChars.path);

    expect(cache.stats().count).toBe(3);
    expect(cache.stats().bytes).toBe(bytesBefore - expectedDrop);
    expect(cache.get(cwd, bigByChars.path)?.highlightedLines).toEqual(bigByCharsHl);
    expect(cache.get(cwd, bigByLines.path)?.highlightedLines).toBeNull();
    expect(cache.get(cwd, bigByLines.path)?.highlightedComplete).toBe(false);
    expect(cache.get(cwd, bigByLines.path)?.lines).toEqual(bigByLinesArr);
    expect(cache.get(cwd, small.path)?.highlightedLines).toEqual(smallHl);

    // Calling with activePath = null trims the remaining large file too while keeping small file highlighted
    const expectedSecondDrop =
      estimateEntryBytes(bigByChars, bigByCharsHl) - estimateEntryBytes(bigByChars, null);
    cache.trimBackgroundHighlights(cwd, null);
    expect(cache.stats().bytes).toBe(bytesBefore - expectedDrop - expectedSecondDrop);
    expect(cache.get(cwd, bigByChars.path)?.highlightedLines).toBeNull();
    expect(cache.get(cwd, small.path)?.highlightedLines).toEqual(smallHl);
  });

  it("isolates entries by cwd without key collisions and supports delete/clearCwd/clear", () => {
    const cache = new FileViewerCache();
    const fa = makeTextFile("b/c.ts", "const x = 1;");
    const fb = makeTextFile("c.ts", "const y = 2;");

    cache.set("/workspace/a", "b/c.ts", {
      stamp: "1",
      content: fa,
      lines: [fa.content!],
      maxLineChars: 12,
      highlightedLines: null,
      highlightedComplete: false,
    });
    cache.set("/workspace/a/b", "c.ts", {
      stamp: "1",
      content: fb,
      lines: [fb.content!],
      maxLineChars: 12,
      highlightedLines: null,
      highlightedComplete: false,
    });

    expect(cache.get("/workspace/a", "b/c.ts")?.content.content).toBe("const x = 1;");
    expect(cache.get("/workspace/a/b", "c.ts")?.content.content).toBe("const y = 2;");

    cache.clearCwd("/workspace/a");
    expect(cache.get("/workspace/a", "b/c.ts")).toBeUndefined();
    expect(cache.get("/workspace/a/b", "c.ts")).toBeDefined();

    cache.delete("/workspace/a/b", "c.ts");
    expect(cache.stats()).toEqual({ count: 0, bytes: 0 });

    cache.set("/workspace/a/b", "c.ts", {
      stamp: "1",
      content: fb,
      lines: [fb.content!],
      maxLineChars: 12,
      highlightedLines: null,
      highlightedComplete: false,
    });
    cache.clear();
    expect(cache.stats()).toEqual({ count: 0, bytes: 0 });
  });

  it("caches normalized text and stable editableLines references per WorkspaceFileContent", () => {
    const file = makeTextFile("src/service.ts", "const a = 1;\r\nconst b = 2;\r\n", "v1");
    const displayLines = ["const a = 1;", "const b = 2;"];
    const first = prepareCachedFileText(file, displayLines);
    const second = prepareCachedFileText(file, displayLines);

    expect(first).toBe(second);
    expect(first.eol).toBe("\r\n");
    expect(first.normalizedText).toBe("const a = 1;\nconst b = 2;\n");
    expect(first.editableLines).toEqual(["const a = 1;", "const b = 2;", ""]);
    expect(first.editableLines).toBe(second.editableLines);

    const noTrailing = makeTextFile("src/no-nl.ts", "const x = 1;\nconst y = 2;", "v1");
    const noTrailingDisplay = ["const x = 1;", "const y = 2;"];
    const prepNoTrailing = prepareCachedFileText(noTrailing, noTrailingDisplay);
    expect(prepNoTrailing.eol).toBe("\n");
    expect(prepNoTrailing.editableLines).toBe(noTrailingDisplay);
  });

  it("reuses complete cached highlights across read-only and editable trailing-newline line counts", () => {
    const cache = new FileViewerCache();
    const file = makeTextFile("src/demo.ts", "const a = 1;\nconst b = 2;\n", "v1");
    const displayLines = ["const a = 1;", "const b = 2;"];
    const hlDisplay = ['<span class="hljs-keyword">const</span> a = 1;', '<span class="hljs-keyword">const</span> b = 2;'];

    cache.set("/path/to/workspace", file.path, {
      stamp: "v1",
      content: file,
      lines: displayLines,
      maxLineChars: 12,
      highlightedLines: hlDisplay,
      highlightedComplete: true,
    });
    const entry = cache.get("/path/to/workspace", file.path);

    // Exact match
    expect(resolveCachedHighlightedLines(entry, displayLines)).toBe(hlDisplay);

    // Editable mode adds trailing empty line -> reuses cached highlights with padded "" (and memoizes result)
    const editableLines = [...displayLines, ""];
    const padded1 = resolveCachedHighlightedLines(entry, editableLines);
    const padded2 = resolveCachedHighlightedLines(entry, editableLines);
    expect(padded1).toEqual([...hlDisplay, ""]);
    expect(padded1).toBe(padded2);

    // Switching back from editable-cached highlights (N+1) to read-only (N) also reuses without re-highlighting
    cache.updateHighlightedLines("/path/to/workspace", file.path, "v1", [...hlDisplay, ""], true);
    expect(resolveCachedHighlightedLines(cache.get("/path/to/workspace", file.path), displayLines)).toEqual(hlDisplay);
  });

  it("preserves per-file scrollLeft, scrollTop, and caret in bounded LRU FileViewStateStore", () => {
    const store = new FileViewStateStore(2);
    store.set("tab1:/path/to/a:src/a.ts", {
      scrollTop: 420,
      scrollLeft: 80,
      caret: { start: 12, end: 18 },
    });
    store.set("tab1:/path/to/a:src/b.ts", {
      scrollTop: 100,
      scrollLeft: 0,
      caret: { start: 5, end: 5 },
    });

    // peek() reads without altering LRU recency
    expect(store.peek("tab1:/path/to/a:src/a.ts")?.scrollTop).toBe(420);

    // Touch a.ts so b.ts evicts first
    expect(store.get("tab1:/path/to/a:src/a.ts")).toEqual({
      scrollTop: 420,
      scrollLeft: 80,
      caret: { start: 12, end: 18 },
    });

    store.set("tab1:/path/to/b:src/c.ts", { scrollTop: 30, scrollLeft: 16, caret: null });
    expect(store.size()).toBe(2);
    expect(store.get("tab1:/path/to/a:src/b.ts")).toBeUndefined();
    expect(store.get("tab1:/path/to/a:src/a.ts")?.scrollLeft).toBe(80);

    // Clear by workspace predicate
    store.clearMatching((key) => key.includes(":/path/to/a:"));
    expect(store.get("tab1:/path/to/a:src/a.ts")).toBeUndefined();
    expect(store.get("tab1:/path/to/b:src/c.ts")?.scrollLeft).toBe(16);
  });
});
