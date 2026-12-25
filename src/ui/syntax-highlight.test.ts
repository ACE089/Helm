import { describe, expect, it } from "vitest";
import {
  LARGE_HIGHLIGHT_CHAR_THRESHOLD,
  LARGE_HIGHLIGHT_LINE_THRESHOLD,
  enhanceJavaHtml,
  highlightCodeLines,
  highlightCodeLinesAsync,
  highlightCodeSlice,
  highlightContainerClass,
  highlightDiffHunkLines,
  highlightSimpleDiffLines,
  highlightSplitDiffRows,
  resolveHighlightLanguage,
  shouldUseProgressiveHighlight,
  splitHighlightedHtmlIntoLines,
} from "./syntax-highlight";

describe("syntax-highlight", () => {
  it.each(["SampleTest.java", "sample.test.ts", "sample_test.py", "sample_test.go", "SampleTest.kt"])("keeps highlighting %s around oversized fixture lines", (filePath) => {
    const code = filePath.endsWith(".py") ? "return True" : "return true;";
    const fixture = '<fixture>&'.repeat(1500);
    const highlighted = highlightCodeLines([code, fixture, code], { filePath })!;
    expect(highlighted).toHaveLength(3);
    expect(highlighted[0]).toContain("hljs-keyword");
    expect(highlighted[2]).toContain("hljs-keyword");
    expect(highlighted[1]).toBe(fixture.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"));
  });

  it("highlights long Java test files without losing multiline token state", () => {
    const lines = [...Array.from({ length: 6500 }, () => 'String value = "fixture text repeated for a large test suite";'), "/**", " * comment", " */", "@Test", "public void checksResult() {}"];
    const html = highlightCodeLines(lines, { filePath: "SampleTest.java" })!;
    expect(html).toHaveLength(lines.length);
    expect(html[6499]).toContain("hljs-string");
    expect(html[6501]).toContain("hljs-comment");
    expect(html[6503]).toContain("hljs-meta");
    expect(html[6504]).toContain("hljs-keyword");
  });

  it("keeps Java text-block endings on oversized fixture lines", () => {
    const lines = ['String sql = """', `${"select value ".repeat(1000)}""";`, "return true;"];
    const html = highlightCodeLines(lines, { filePath: "SampleTest.java" })!;
    expect(html[0]).toContain("hljs-string");
    expect(html[2]).toContain("hljs-keyword");
    expect(html[2]).not.toContain("hljs-string");
  });

  it("resolves languages from explicit hints, extensions, and exact filenames", () => {
    expect(resolveHighlightLanguage("typescript", null)).toBe("typescript");
    expect(resolveHighlightLanguage("tsx", null)).toBe("typescript");
    expect(resolveHighlightLanguage(null, "src/SampleCollector.java")).toBe("java");
    expect(resolveHighlightLanguage(null, "pom.xml")).toBe("xml");
    expect(resolveHighlightLanguage(null, "Dockerfile.prod")).toBe("dockerfile");
    expect(resolveHighlightLanguage(null, "application.properties")).toBe("properties");
    expect(resolveHighlightLanguage(null, "build.gradle")).toBe("groovy");
    expect(resolveHighlightLanguage(null, "notes.unknownext")).toBeNull();
  });

  it("preserves balanced span tags across multi-line comments", () => {
    const lines = [
      "/**",
      " * Javadoc comment",
      " */",
      "@Override",
      'public void init() { String s = "ok"; }',
    ];
    const highlighted = highlightCodeLines(lines, { filePath: "Demo.java" });
    expect(highlighted).not.toBeNull();
    expect(highlighted!).toHaveLength(lines.length);
    // All 3 Javadoc lines must have balanced hljs-doctag/comment spans
    expect(highlighted![0]).toContain("hljs-comment");
    expect(highlighted![1]).toContain("hljs-comment");
    expect(highlighted![2]).toContain("hljs-comment");
    // Annotation & keyword & string
    expect(highlighted![3]).toContain("hljs-meta");
    expect(highlighted![4]).toContain("hljs-keyword");
    expect(highlighted![4]).toContain("hljs-string");
  });

  it("handles nested spans across newlines cleanly in splitHighlightedHtmlIntoLines", () => {
    const html = '<span class="a"><span class="b">line1\nline2</span>\nline3</span>';
    expect(splitHighlightedHtmlIntoLines(html)).toEqual([
      '<span class="a"><span class="b">line1</span></span>',
      '<span class="a"><span class="b">line2</span></span>',
      '<span class="a">line3</span>',
    ]);
  });

  it("highlights unified, split, and simple diff hunks per side", () => {
    const unified = highlightDiffHunkLines(
      [
        { type: "context", text: "public class Foo {" },
        { type: "del", text: '  String oldVal = "a";' },
        { type: "add", text: '  String newVal = "b";' },
      ],
      "Foo.java",
    );
    expect(unified).not.toBeNull();
    expect(unified![0]).toContain("hljs-keyword");
    expect(unified![1]).toContain("hljs-string");
    expect(unified![2]).toContain("hljs-string");

    const split = highlightSplitDiffRows(
      [
        {
          left: { kind: "del", text: "const x = 1;" },
          right: { kind: "add", text: "const x = 2;" },
        },
        {
          left: { kind: "empty", text: "" },
          right: { kind: "add", text: 'return "ok";' },
        },
      ],
      "app.ts",
    );
    expect(split).not.toBeNull();
    expect(split!.left[0]).toContain("hljs-keyword");
    expect(split!.left[1]).toBeNull();
    expect(split!.right[1]).toContain("hljs-string");

    const simple = highlightSimpleDiffLines(
      [
        { kind: "remove", text: "let a = 1;" },
        { kind: "add", text: "const a = 2;" },
      ],
      "index.ts",
    );
    expect(simple).not.toBeNull();
    expect(simple![0]).toContain("hljs-keyword");
    expect(simple![1]).toContain("hljs-number");
  });

  it("marks Java ALL_CAPS constants but not those in strings, comments, annotations or escaped text", () => {
    const lines = [
      "// MAX_SIZE in a comment",
      '@SuppressWarnings("UNUSED_X")',
      'String s = "DEFAULT_NAME";',
      "Type t = DatasourceType.MYSQL; int n = LIMIT_2 + 0xFF + T;",
      "if (a && B_C) { x = \"&quot; }",
    ];
    const html = highlightCodeLines(lines, { filePath: "A.java" })!;
    const consts = (line: string) => [...line.matchAll(/<span class="hl-const">([^<]*)<\/span>/g)].map((m) => m[1]);
    expect(consts(html[0])).toEqual([]);
    expect(consts(html[1])).toEqual([]);
    expect(consts(html[2])).toEqual([]);
    expect(consts(html[3])).toEqual(["MYSQL", "LIMIT_2"]);
    expect(consts(html[4])).toEqual(["B_C"]);
    expect(html[4]).toContain("&amp;&amp;");
    for (const line of html) expect(line.match(/<span/g)?.length ?? 0).toBe(line.match(/<\/span>/g)?.length ?? 0);
  });

  it("marks declared Java constants that highlight.js wraps as variables", () => {
    const html = highlightCodeLines(["private static final int MAX_SIZE = 10;"], { filePath: "A.java" })![0];
    expect(html).toContain('<span class="hl-const">MAX_SIZE</span>');
  });

  it("highlights Java static final constants, enum constants, member fields, and this.field like IDEA", () => {
    const lines = [
      "public class SessionSearchFilter {",
      '    public static final String SEARCH_TYPE_ALL = "ALL";',
      "    private static final TypeReference<Map<String, Object>> MAP_TYPE_REF = new TypeReference<>() {",
      "    };",
      "    private static final Logger log = LoggerFactory.getLogger(SessionSearchFilter.class);",
      "    private static final Map<String, List<Integer>> cacheMap = new HashMap<>();",
      "    public enum MatchMode {",
      "        CONTAINS_IGNORE_CASE,",
      "        EXACT_CASE_SENSITIVE",
      "    }",
      "    public enum SearchDimension {",
      "        SQL(MatchMode.CONTAINS_IGNORE_CASE);",
      "        private final MatchMode defaultMatchMode;",
      "        @Nullable private final String[] aliases = {};",
      "        protected volatile boolean running;",
      "        private int count = 0;",
      "        SearchDimension(MatchMode defaultMatchMode) {",
      "            this.defaultMatchMode = defaultMatchMode;",
      '            final String localVar = "LOCAL_TEXT";',
      "            this.init();",
      "        }",
      "        public MatchMode getDefaultMatchMode() { return this.defaultMatchMode; }",
      "        public static <T> List<T> of(T item) { return List.of(item); }",
      "    }",
      "    /*",
      "     * private final int commentedField = 1;",
      "     */",
      "}",
    ];
    const html = highlightCodeLines(lines, { filePath: "SessionSearchFilter.java" })!;
    const extract = (line: string, cls: "hl-const" | "hl-field") =>
      [...line.matchAll(new RegExp(`<span class="${cls}">([^<]*)<\\/span>`, "g"))].map((m) => m[1]);

    expect(extract(html[0], "hl-const")).toEqual([]);
    expect(extract(html[0], "hl-field")).toEqual([]);
    expect(extract(html[1], "hl-const")).toEqual(["SEARCH_TYPE_ALL"]);
    expect(extract(html[2], "hl-const")).toEqual(["MAP_TYPE_REF"]);
    expect(extract(html[4], "hl-const")).toEqual(["log"]);
    expect(extract(html[5], "hl-const")).toEqual(["cacheMap"]);
    expect(extract(html[7], "hl-const")).toEqual(["CONTAINS_IGNORE_CASE"]);
    expect(extract(html[11], "hl-const")).toEqual(["SQL", "CONTAINS_IGNORE_CASE"]);
    expect(extract(html[12], "hl-field")).toEqual(["defaultMatchMode"]);
    expect(extract(html[12], "hl-const")).toEqual([]);
    expect(extract(html[13], "hl-field")).toEqual(["aliases"]);
    expect(extract(html[14], "hl-field")).toEqual(["running"]);
    expect(extract(html[15], "hl-field")).toEqual(["count"]);
    // `this.defaultMatchMode` highlighted, parameter `defaultMatchMode` not highlighted
    expect(extract(html[17], "hl-field")).toEqual(["defaultMatchMode"]);
    // Local `final` variable and string literal not highlighted
    expect(extract(html[18], "hl-field")).toEqual([]);
    expect(extract(html[18], "hl-const")).toEqual([]);
    // Method call `this.init()` not highlighted as a field
    expect(extract(html[19], "hl-field")).toEqual([]);
    // Method return & generic static method not misclassified as fields
    expect(extract(html[21], "hl-field")).toEqual(["defaultMatchMode"]);
    expect(extract(html[22], "hl-field")).toEqual([]);
    expect(extract(html[22], "hl-const")).toEqual([]);
    // Commented field inside block comment ignored
    expect(extract(html[25], "hl-field")).toEqual([]);

    for (const line of html) {
      expect(line.match(/<span/g)?.length ?? 0).toBe(line.match(/<\/span>/g)?.length ?? 0);
    }
  });

  it("highlights Java method declarations (including array return types) and static method calls like IDEA", () => {
    const lines = [
      "public class SessionSearchFilter {",
      "    public List<FieldRule> resolveActiveRules(List<FieldRule> configuredRules) {",
      "        if (StringUtils.isBlank(searchType)) {",
      "            return Collections.emptyList();",
      "        }",
      "        return configuredRules.stream().toList();",
      "    }",
      "    protected String[] getNames(int limit) throws IOException {",
      "        return new String[0];",
      "    }",
      "    public SessionSearchFilter(MatchMode mode) {}",
      "    boolean ok = MatchMode.CONTAINS_IGNORE_CASE.matches(a, b);",
      "}",
    ];
    const html = highlightCodeLines(lines, { filePath: "SessionSearchFilter.java" })!;

    // Standard method & constructor get hljs-title function_ (styled by .hl-java .hljs-title.function_)
    expect(html[1]).toContain('<span class="hljs-title function_">resolveActiveRules</span>');
    expect(html[10]).toContain('<span class="hljs-title function_">SessionSearchFilter</span>');
    // Array return type missed by highlight.js falls back to hl-method
    expect(html[7]).toContain('<span class="hl-method">getNames</span>');
    // Static method calls on PascalCase classes get hl-static-call (italic like IDEA)
    expect(html[2]).toContain('<span class="hl-static-call">isBlank</span>');
    expect(html[3]).toContain('<span class="hl-static-call">emptyList</span>');
    // Instance method calls and calls on ALL_CAPS enum constants are not marked as static calls
    expect(html[5]).not.toContain("hl-static-call");
    expect(html[11]).toContain('<span class="hl-const">CONTAINS_IGNORE_CASE</span>');
    expect(html[11]).not.toContain("hl-static-call");

    for (const line of html) {
      expect(line.match(/<span/g)?.length ?? 0).toBe(line.match(/<\/span>/g)?.length ?? 0);
    }
  });

  it("returns hl-java container class only for Java files and languages", () => {
    expect(highlightContainerClass({ filePath: "src/SessionSearchFilter.java" })).toBe("hljs hl-java");
    expect(highlightContainerClass({ language: "java" })).toBe("hljs hl-java");
    expect(highlightContainerClass({ filePath: "src/app.ts" })).toBe("hljs");
    expect(highlightContainerClass({ filePath: "notes.txt" })).toBe("hljs");
  });

  it("leaves non-Java output untouched", () => {
    const html = highlightCodeLines(["const MAX_SIZE = 1;"], { filePath: "a.ts" })![0];
    expect(html).not.toContain("hl-const");
    expect(enhanceJavaHtml("plain &lt;ABC&gt;")).toBe('plain &lt;ABC&gt;'.replace("ABC", '<span class="hl-const">ABC</span>'));
  });

  it("fast-paths Java imports, package declarations, comments, and mid-line comment exits accurately", () => {
    const lines = [
      "package com.example.demo;",
      "import java.util.List;",
      "import static java.util.Collections.EMPTY_LIST;",
      "public class SampleService {",
      "    /* multi-line comment",
      "     * private static final int IGNORED = 1;",
      "     */ private static final int ACTIVE_LIMIT = 42;",
      "    /* end */ int x = MAX_COUNT;",
      "    }",
      "}",
    ];
    const html = highlightCodeLines(lines, { filePath: "SampleService.java" })!;
    expect(html).toHaveLength(lines.length);
    // Import / package lines are untouched by Java constant wrapping
    expect(html[0]).not.toContain("hl-const");
    expect(html[2]).not.toContain("hl-const");
    // Inside comment ignored
    expect(html[5]).not.toContain("hl-const");
    // Token after closing block comment on line 6 & 7 still highlighted
    expect(html[6]).toContain('<span class="hl-const">ACTIVE_LIMIT</span>');
    expect(html[7]).toContain('<span class="hl-const">MAX_COUNT</span>');
    for (const line of html) {
      expect(line.match(/<span/g)?.length ?? 0).toBe(line.match(/<\/span>/g)?.length ?? 0);
    }
  });

  it("handles trailing newlines and unclosed tags cleanly in splitHighlightedHtmlIntoLines", () => {
    expect(splitHighlightedHtmlIntoLines("")).toEqual([""]);
    expect(splitHighlightedHtmlIntoLines("a\n")).toEqual(["a", ""]);
    expect(splitHighlightedHtmlIntoLines("a\nb<unclosed")).toEqual(["a", "b<unclosed"]);
    expect(splitHighlightedHtmlIntoLines('<span class="x">a\n\nb</span>')).toEqual([
      '<span class="x">a</span>',
      '<span class="x"></span>',
      '<span class="x">b</span>',
    ]);
  });

  it("detects progressive highlighting thresholds by line count and char count", () => {
    expect(LARGE_HIGHLIGHT_LINE_THRESHOLD).toBe(600);
    expect(LARGE_HIGHLIGHT_CHAR_THRESHOLD).toBe(48_000);

    expect(shouldUseProgressiveHighlight(["const x = 1;"])).toBe(false);
    expect(shouldUseProgressiveHighlight(Array.from({ length: 600 }, () => "x"))).toBe(false);
    expect(shouldUseProgressiveHighlight(Array.from({ length: 601 }, () => "x"))).toBe(true);
    expect(shouldUseProgressiveHighlight(["a"], 48_001)).toBe(true);
    expect(shouldUseProgressiveHighlight(["a".repeat(48_001)])).toBe(true);
  });

  it("highlights clamped slices synchronously via highlightCodeSlice", () => {
    const lines = [
      "const a = 1;",
      "const b = 2;",
      'const c = "ok";',
      "return a + b;",
    ];
    expect(highlightCodeSlice(lines, 0, 2, { filePath: "notes.txt" })).toBeNull();

    const slice = highlightCodeSlice(lines, 1, 3, { filePath: "src/demo.ts" })!;
    expect(slice).toBeInstanceOf(Map);
    expect([...slice.keys()]).toEqual([1, 2]);
    expect(slice.get(1)).toContain("hljs-keyword");
    expect(slice.get(2)).toContain("hljs-string");

    // Clamping out-of-range bounds
    const clamped = highlightCodeSlice(lines, -5, 99, { filePath: "src/demo.ts" })!;
    expect(clamped.size).toBe(4);
    expect(highlightCodeSlice(lines, 3, 2, { filePath: "src/demo.ts" })!.size).toBe(0);
  });

  it("produces exact line-for-line parity between highlightCodeLinesAsync and highlightCodeLines on large files", async () => {
    const javaLines = [
      "package com.example.demo;",
      "public class SampleService {",
      "    /**",
      "     * Multi-line javadoc comment",
      "     */",
      ...Array.from(
        { length: 700 },
        (_, i) =>
          i % 10 === 0
            ? `    private static final int LIMIT_${i} = ${i};`
            : `    private final String field${i} = "val_${i}";`,
      ),
      "    public int compute() { return this.field1.length() + Math.max(1, LIMIT_0); }",
      "}",
    ];
    const syncJava = highlightCodeLines(javaLines, { filePath: "SampleService.java" });
    const asyncJava = await highlightCodeLinesAsync(javaLines, {
      filePath: "SampleService.java",
      chunkSize: 120,
    });
    expect(asyncJava).toEqual(syncJava);

    const tsLines = Array.from({ length: 650 }, (_, i) => `export const item${i} = "${i}";`);
    const syncTs = highlightCodeLines(tsLines, { filePath: "src/demo.ts" });
    const asyncTs = await highlightCodeLinesAsync(tsLines, { filePath: "src/demo.ts" });
    expect(asyncTs).toEqual(syncTs);

    // Small file delegates cleanly
    expect(await highlightCodeLinesAsync(["const x = 1;"], { filePath: "src/demo.ts" })).toEqual(
      highlightCodeLines(["const x = 1;"], { filePath: "src/demo.ts" }),
    );
    // Unsupported language returns null immediately
    expect(await highlightCodeLinesAsync(["plain"], { filePath: "notes.txt" })).toBeNull();
  });

  it("cancels highlightCodeLinesAsync cleanly when AbortSignal aborts", async () => {
    const lines = Array.from({ length: 1200 }, (_, i) => `private static final int N_${i} = ${i};`);

    // Already aborted before start
    const preAborted = new AbortController();
    preAborted.abort();
    expect(
      await highlightCodeLinesAsync(lines, {
        filePath: "SampleService.java",
        signal: preAborted.signal,
      }),
    ).toBeNull();

    // Aborted mid-flight
    const midController = new AbortController();
    const promise = highlightCodeLinesAsync(lines, {
      filePath: "SampleService.java",
      signal: midController.signal,
      chunkSize: 100,
    });
    midController.abort();
    expect(await promise).toBeNull();
  });
});
