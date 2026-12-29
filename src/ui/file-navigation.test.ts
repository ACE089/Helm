import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { createMockBridge } from "../bridge/mock";
import type { WorkspaceFileEntry } from "../bridge/types";
import {
  clearJavaLookups,
  countJavaCallArgs,
  countJavaDeclParams,
  declarationLineForLanguage,
  findMatches,
  javaDeclarationLine,
  javaMethodDeclarationLine,
  javaMethodLineInType,
  lookupExternalDependency,
  lookupJavaFiles,
  maskJavaSource,
  matchingFiles,
  normalizeRelativePath,
  plainOffsetInElement,
  readRelativeFileReference,
  referenceAt,
} from "./file-navigation";
import { filterSymbolMatches, SymbolMatchesPicker } from "./SymbolMatchesPicker";

function file(path: string): WorkspaceFileEntry {
  return { name: path.split("/").pop()!, path, isDir: false, size: 1, isHidden: false };
}

function searched(r: { query: string }, entries: WorkspaceFileEntry[]) {
  return entries.filter((e) => e.path.toLowerCase().includes(r.query.toLowerCase()));
}

function at(line: string, token: string, source: string, lines: readonly string[] = [line], nth = 0) {
  let from = -1;
  for (let i = 0; i <= nth; i += 1) from = line.indexOf(token, from + 1);
  return referenceAt(line, from + 1, source, lines);
}

const JAVA_SOURCE = "repoA/src/main/java/com/app/Service.java";

describe("referenceAt", () => {
  it("resolves a Java type used outside the import to its imported package", () => {
    const lines = [
      "package com.app;",
      "import com.foo.model.DatasourceType;",
      "  var t = DatasourceType.MYSQL;",
    ];
    const ref = at(lines[2], "DatasourceType", JAVA_SOURCE, lines)!;
    expect(ref.typeName).toBe("DatasourceType");
    expect(ref.targetPath).toBe("com/foo/model/DatasourceType");
    expect(lines[2].slice(ref.start, ref.end)).toBe("DatasourceType");
  });

  it("does not treat constants, packages or string text as types", () => {
    const lines = ["import com.foo.DatasourceType;", 'var s = "DatasourceType";', "x = DatasourceType.MYSQL;"];
    expect(at(lines[2], "MYSQL", JAVA_SOURCE, lines)?.member).toBe("MYSQL");
    expect(at(lines[0], "foo", JAVA_SOURCE, lines)).toBeNull();
    expect(at(lines[1], "DatasourceType", JAVA_SOURCE, lines)).toBeNull();
  });

  it("uses the package suffix on the import line itself", () => {
    const line = "import com.foo.DatasourceType;";
    const ref = at(line, "DatasourceType", JAVA_SOURCE)!;
    expect(ref.targetPath).toBe("com/foo/DatasourceType");
    expect(ref.suffix).toBe(true);
  });

  it("resolves TS relative imports against the source directory", () => {
    const source = "web/src/ui/Panel.tsx";
    const line = 'import { Thing } from "../shared/Thing";';
    expect(at(line, "../shared/Thing", source)?.targetPath).toBe("web/src/shared/Thing");
    expect(at(line, "Thing", source)?.targetPath).toBe("web/src/shared/Thing");
    expect(at('import x from "./x.css";', "./x.css", source)?.targetPath).toBe("web/src/ui/x.css");
  });

  it("rejects workspace escapes and non-path strings", () => {
    expect(at('import a from "../../../../a";', "../../../../a", "web/src/Panel.ts")).toBeNull();
    expect(normalizeRelativePath("a", "../../x")).toBeNull();
    expect(at('const t = "application/json";', "application/json", "a.ts")).toBeNull();
    expect(at('import React from "react";', "react", "a.ts")).toMatchObject({
      externalDep: { ecosystem: "node", specifier: "react" },
    });
  });
});

describe("matchingFiles", () => {
  const ref = (line: string, token: string, source: string, lines?: string[]) => at(line, token, source, lines)!;

  it("keeps every explicit import match, sorted so the source repository comes first", () => {
    const lines = ["import com.foo.Type;", "Type t;"];
    const r = ref(lines[1], "Type", JAVA_SOURCE, lines);
    const entries = [
      file("repoA/src/main/java/com/foo/Type.java"),
      file("repoB/src/main/java/com/foo/Type.java"),
      file("repoA/src/main/java/com/other/Type.java"),
      file("repoA/docs/Type.md"),
    ];
    expect(matchingFiles(r, entries).map((e) => e.path)).toEqual([
      "repoA/src/main/java/com/foo/Type.java",
      "repoB/src/main/java/com/foo/Type.java",
    ]);
  });

  it("returns every candidate when the import is ambiguous across unrelated repos", () => {
    const lines = ["import com.foo.Type;"];
    const r = ref(lines[0], "Type", "repoC/A.java", lines);
    const entries = [file("repoA/com/foo/Type.java"), file("repoB/com/foo/Type.java")];
    expect(matchingFiles(r, entries)).toHaveLength(2);
  });

  it("prefers the same package for un-imported types and never substring matches", () => {
    const r = ref("Helper h;", "Helper", JAVA_SOURCE);
    const entries = [
      file("repoA/src/main/java/com/app/Helper.java"),
      file("repoA/src/main/java/com/zzz/Helper.java"),
      file("repoA/src/main/java/com/app/HelperImpl.java"),
    ];
    expect(matchingFiles(r, searched(r, entries)).map((e) => e.path)[0]).toBe("repoA/src/main/java/com/app/Helper.java");
  });

  it("resolves TS extensions and index files by exact normalized path", () => {
    const source = "web/src/ui/Panel.tsx";
    const r = ref('import a from "../shared";', "../shared", source);
    expect(matchingFiles(r, [file("web/src/shared/index.ts"), file("other/web/src/shared/index.ts")]).map((e) => e.path))
      .toEqual(["web/src/shared/index.ts"]);
    const r2 = ref('import a from "./util.js";', "./util.js", source);
    const utilEntries = [file("web/src/ui/util.ts")];
    expect(matchingFiles(r2, searched(r2, utilEntries)).map((e) => e.path)).toEqual(["web/src/ui/util.ts"]);
    expect(matchingFiles(r2, [file("web/src/ui/util-more.ts")])).toEqual([]);
  });
});

describe("java member references", () => {
  const source = "base/src/main/java/org/example/catalog/base/jdbc/SampleJdbcClient.java";
  const lines = [
    "package org.example.catalog.base.jdbc;",
    "import java.sql.ResultSet;",
    "import static java.sql.Statement.CLOSE_CURRENT_RESULT;",
    "import com.example.DatasourceType;",
    "    stmt = conn.createStatement(ResultSet.TYPE_FORWARD_ONLY, ResultSet.CONCUR_READ_ONLY);",
    "    use(CLOSE_CURRENT_RESULT);",
    "    if (t == DatasourceType . MYSQL) {}",
  ];

  it("resolves both the type and the member in a qualified constant", () => {
    const type = at(lines[4], "ResultSet", source, lines)!;
    expect(type.typeName).toBe("ResultSet");
    expect(type.member).toBeUndefined();
    expect(type.jdkPath).toBe("jdk:/java/sql/ResultSet.java");
    expect(lines[4].slice(type.start, type.end)).toBe("ResultSet");
    const member = at(lines[4], "TYPE_FORWARD_ONLY", source, lines)!;
    expect(member.typeName).toBe("ResultSet");
    expect(member.member).toBe("TYPE_FORWARD_ONLY");
    expect(member.jdkPath).toBe("jdk:/java/sql/ResultSet.java");
    expect(lines[4].slice(member.start, member.end)).toBe("TYPE_FORWARD_ONLY");
  });

  it("handles static imports, spaced dots and workspace owners", () => {
    const imported = at(lines[2], "CLOSE_CURRENT_RESULT", source, lines)!;
    expect(imported).toMatchObject({ typeName: "Statement", member: "CLOSE_CURRENT_RESULT", jdkPath: "jdk:/java/sql/Statement.java" });
    expect(at(lines[5], "CLOSE_CURRENT_RESULT", source, lines)).toMatchObject({ typeName: "Statement" });
    const spaced = at(lines[6], "MYSQL", source, lines)!;
    expect(spaced).toMatchObject({ typeName: "DatasourceType", member: "MYSQL", targetPath: "com/example/DatasourceType" });
    expect(spaced.jdkPath).toBeUndefined();
  });
});

describe("Java constant navigation", () => {
  it.each(["interface Errors", "class Errors"])("finds declarations and local uses in %s", (owner) => {
    const lines = [
      "package example;",
      "public " + owner + " {",
      '  String INVALID_INPUT = "invalid";',
      "  public static final int MAX_SIZE = 10;",
      "  String MESSAGE = INVALID_INPUT;",
      '  String OTHER = "INVALID_INPUT";',
      "  // MAX_SIZE",
      "}",
    ];
    for (const [i, symbol] of [[2, "INVALID_INPUT"], [3, "MAX_SIZE"]] as const) {
      for (const hoverOnly of [true, false]) {
        const ref = referenceAt(lines[i], lines[i].indexOf(symbol) + 1, JAVA_SOURCE, lines, i, { hoverOnly });
        expect(ref).toMatchObject({ member: symbol, constantKind: "declaration", callKind: "constant" });
        if (!hoverOnly) expect(ref).toMatchObject({ ownerType: "Errors", ownerPackage: "example" });
      }
    }
    expect(at(lines[4], "INVALID_INPUT", JAVA_SOURCE, lines)).toMatchObject({ sameFileLine: 3 });
    expect(at(lines[5], "INVALID_INPUT", JAVA_SOURCE, lines)).toBeNull();
    expect(at(lines[6], "MAX_SIZE", JAVA_SOURCE, lines)).toBeNull();
  });

  it.each(["import static example.Errors.*;", "class Use implements Errors {"])(
    "resolves unqualified uses through %s", (header) => {
      const lines = ["package client;", header, "  String a = INVALID_INPUT;", "}"];
      if (header.startsWith("import")) lines.splice(2, 0, "class Use {");
      expect(at(lines.at(-2)!, "INVALID_INPUT", JAVA_SOURCE, lines)).toMatchObject({
        ownerType: "Use", ownerPackage: "client", constantKind: "reference", callKind: "constant",
      });
    },
  );
});

describe("javaDeclarationLine", () => {
  const jdk = [
    "/**",
    " * Example: public interface ResultSet { int TYPE_FORWARD_ONLY = 0; }",
    " */",
    "public interface ResultSet extends Wrapper {",
    '    String s = "interface ResultSet { int TYPE_FORWARD_ONLY = 9; }";',
    "    // int TYPE_FORWARD_ONLY = 2;",
    "    int TYPE_FORWARD_ONLY = 1003;",
    "    void use() { int x = TYPE_FORWARD_ONLY; }",
    "}",
  ].join("\n");

  it("finds the type and interface constant, ignoring comments, strings and usages", () => {
    expect(javaDeclarationLine(jdk, "ResultSet")).toBe(4);
    expect(javaDeclarationLine(jdk, "ResultSet", "TYPE_FORWARD_ONLY")).toBe(7);
  });

  it("keeps line numbers correct across escaped quotes and text blocks", () => {
    const text = [
      'class Holder {',
      '    String a = "say \\"class Fake {\\"";',
      '    String b = """',
      '        class Fake2 { int MARK = 1; }',
      '        """;',
      '    int MARK = 2;',
      '}',
    ].join("\n");
    expect(javaDeclarationLine(text, "Fake")).toBeUndefined();
    expect(javaDeclarationLine(text, "Holder", "MARK")).toBe(6);
  });

  it("finds enum constants, including same-line lists and constructors", () => {
    const text = [
      "package a;",
      "public enum DatasourceType {",
      "    MYSQL(1, \"mysql\"), ORACLE(2, \"oracle\"),",
      "    PG(3, \"pg\");",
      "    static final int MAX = 3;",
      "    DatasourceType(int i, String n) { int v = MYSQL.hashCode(); }",
      "}",
    ].join("\n");
    expect(javaDeclarationLine(text, "DatasourceType")).toBe(2);
    expect(javaDeclarationLine(text, "DatasourceType", "MYSQL")).toBe(3);
    expect(javaDeclarationLine(text, "DatasourceType", "ORACLE")).toBe(3);
    expect(javaDeclarationLine(text, "DatasourceType", "PG")).toBe(4);
    expect(javaDeclarationLine(text, "DatasourceType", "MAX")).toBe(5);
    expect(javaDeclarationLine(text, "DatasourceType", "MISSING")).toBe(2);
    expect(javaDeclarationLine(text, "Other")).toBeUndefined();
  });
});

describe("lookupJavaFiles", () => {
  const entries = [file("a/Type.java")];

  it("shares in-flight and cached lookups per cwd and query", async () => {
    clearJavaLookups();
    let calls = 0;
    const load = async () => {
      calls += 1;
      return entries;
    };
    await Promise.all([lookupJavaFiles("/w", "Type", load), lookupJavaFiles("/w", "Type", load)]);
    await lookupJavaFiles("/w", "Type", load);
    expect(calls).toBe(1);
    await lookupJavaFiles("/other", "Type", load);
    expect(calls).toBe(2);
    clearJavaLookups();
    await lookupJavaFiles("/w", "Type", load);
    expect(calls).toBe(3);
  });

  it("drops rejected, empty and oversized results so they are retried", async () => {
    clearJavaLookups();
    let calls = 0;
    await expect(lookupJavaFiles("/w", "Bad", async () => { calls += 1; throw new Error("x"); })).rejects.toThrow();
    await Promise.resolve();
    await lookupJavaFiles("/w", "Bad", async () => { calls += 1; return []; });
    await Promise.resolve();
    await lookupJavaFiles("/w", "Bad", async () => { calls += 1; return Array.from({ length: 25 }, (_, i) => file(`p${i}/Bad.java`)); });
    await Promise.resolve();
    await lookupJavaFiles("/w", "Bad", async () => { calls += 1; return entries; });
    expect(calls).toBe(4);
  });
});

describe("findMatches", () => {
  it("is case-insensitive, literal and non-overlapping per line", () => {
    const m = findMatches(["aaaa", "A.B(a.b(", "none"], "A.b(");
    expect(Array.from(m.lines)).toEqual([1, 1]);
    expect(Array.from(m.columns)).toEqual([0, 4]);
    const repeated = findMatches(["aaaa"], "AA");
    expect(repeated.count).toBe(2);
    expect(Array.from(repeated.columns)).toEqual([0, 2]);
  });

  it("treats regex metacharacters literally and empty queries as no match", () => {
    expect(findMatches(["a+b [x] (y) $1 \\d"], "[x] (y)").count).toBe(1);
    expect(findMatches(["abc"], "").count).toBe(0);
    expect(findMatches(["İstanbul"], "stan").count).toBe(1);
  });

  it("supports optional caseSensitive and wholeWord matching modes", () => {
    const lines = ["const Foo = foo + foobar + myFoo;"];
    const cs = findMatches(lines, "foo", { caseSensitive: true });
    expect(Array.from(cs.columns)).toEqual([12, 18]);

    const ww = findMatches(lines, "foo", { wholeWord: true });
    expect(Array.from(ww.columns)).toEqual([6, 12]);

    const both = findMatches(lines, "foo", { caseSensitive: true, wholeWord: true });
    expect(Array.from(both.columns)).toEqual([12]);
  });
});

describe("java method navigation", () => {
  const filterSource = "demo-console/src/main/java/com/demo/SessionSearchFilter.java";
  const filterLines = [
    "package com.demo;",
    "import org.apache.commons.lang3.StringUtils;",
    "import static java.util.Objects.requireNonNull;",
    "public class SessionSearchFilter {",
    "    public enum SearchDimension {",
    "        SQL;",
    "        private final MatchMode defaultMatchMode = MatchMode.EXACT;",
    "        public MatchMode getDefaultMatchMode() { return defaultMatchMode; }",
    "        public static SearchDimension fromName(String name) { return SQL; }",
    "    }",
    "    public List<FieldRule> resolveActiveRules(List<FieldRule> configuredRules, String searchType) {",
    "        if (StringUtils.isBlank(searchType)) {",
    "            return requireNonNull(configuredRules);",
    "        }",
    "        SearchDimension dimension = SearchDimension.fromName(searchType);",
    "        MatchMode mode = dimension.getDefaultMatchMode();",
    "        return this.resolveActiveRules(configuredRules, null);",
    "    }",
    "}",
  ];

  const atLine = (lineIdx: number, token: string, lines: readonly string[] = filterLines, source = filterSource, nth = 0) => {
    const line = lines[lineIdx];
    let from = -1;
    for (let i = 0; i <= nth; i += 1) from = line.indexOf(token, from + 1);
    return referenceAt(line, from + 1, source, lines, lineIdx);
  };

  it("recognizes method declarations for Find Usages with enclosing ownerType", () => {
    const decl = atLine(10, "resolveActiveRules")!;
    expect(decl).toMatchObject({
      methodKind: "declaration",
      member: "resolveActiveRules",
      ownerType: "SessionSearchFilter",
    });

    const nestedDecl = atLine(8, "fromName")!;
    expect(nestedDecl).toMatchObject({
      methodKind: "declaration",
      member: "fromName",
      ownerType: "SearchDimension",
    });
  });

  it("resolves same-file static, instance, and this method calls to exact declaration lines", () => {
    // SearchDimension.fromName(...) -> line 9 in same file
    expect(atLine(14, "fromName")).toMatchObject({
      methodKind: "call",
      typeName: "SearchDimension",
      member: "fromName",
      sameFileLine: 9,
    });
    // dimension.getDefaultMatchMode() -> infers SearchDimension -> line 8 in same file
    expect(atLine(15, "getDefaultMatchMode")).toMatchObject({
      methodKind: "call",
      typeName: "SearchDimension",
      member: "getDefaultMatchMode",
      sameFileLine: 8,
    });
    // this.resolveActiveRules(...) -> line 11 in same file
    expect(atLine(16, "resolveActiveRules")).toMatchObject({
      methodKind: "call",
      member: "resolveActiveRules",
      sameFileLine: 11,
    });
  });

  it("resolves imported static method calls, static imports, and cross-file field/param method calls", () => {
    expect(atLine(11, "isBlank")).toMatchObject({
      methodKind: "call",
      typeName: "StringUtils",
      member: "isBlank",
      targetPath: "org/apache/commons/lang3/StringUtils",
    });
    expect(atLine(12, "requireNonNull")).toMatchObject({
      methodKind: "call",
      typeName: "Objects",
      member: "requireNonNull",
      jdkPath: "jdk:/java/util/Objects.java",
    });

    const callerLines = [
      "package com.demo;",
      "import com.demo.SessionSearchFilter;",
      "public class DatabaseService {",
      "    private final SessionSearchFilter sessionSearchFilter;",
      "    void run() {",
      '        sessionSearchFilter.resolveActiveRules(rules, "ALL");',
      "        var fn = sessionSearchFilter::resolveActiveRules;",
      "        unknownObj.someHelper(1);",
      "    }",
      "}",
    ];
    const callerSource = "demo-console/src/main/java/com/demo/DatabaseService.java";
    expect(atLine(5, "resolveActiveRules", callerLines, callerSource)).toMatchObject({
      methodKind: "call",
      typeName: "SessionSearchFilter",
      member: "resolveActiveRules",
      targetPath: "com/demo/SessionSearchFilter",
    });
    expect(atLine(6, "resolveActiveRules", callerLines, callerSource)).toMatchObject({
      methodKind: "call",
      typeName: "SessionSearchFilter",
      member: "resolveActiveRules",
    });
    expect(atLine(7, "someHelper", callerLines, callerSource)).toMatchObject({
      methodKind: "call",
      member: "someHelper",
    });
    expect(atLine(7, "someHelper", callerLines, callerSource)?.typeName).toBeUndefined();
  });

  it("locates Java method declarations in javaDeclarationLine and javaMethodDeclarationLine", () => {
    const text = filterLines.join("\n");
    expect(javaDeclarationLine(text, "SessionSearchFilter", "resolveActiveRules")).toBe(11);
    expect(javaDeclarationLine(text, "SearchDimension", "fromName")).toBe(9);
    expect(javaDeclarationLine(text, "SearchDimension", "getDefaultMatchMode")).toBe(8);
    expect(javaMethodDeclarationLine(text, "resolveActiveRules", "SessionSearchFilter")).toBe(11);
  });

  it("ignores method-like text inside comments and strings", () => {
    const lines = [
      "public class Demo {",
      "    // resolveActiveRules(a, b);",
      '    String s = "filter.resolveActiveRules(a, b)";',
      "}",
    ];
    expect(atLine(1, "resolveActiveRules", lines, filterSource)).toBeNull();
    expect(atLine(2, "resolveActiveRules", lines, filterSource)).toBeNull();
  });

  it("renders SymbolMatchesPicker with highlighted method name, line numbers, and test-file tint", () => {
    const html = renderToStaticMarkup(
      createElement(SymbolMatchesPicker, {
        symbol: "resolveActiveRules",
        ownerType: "SessionSearchFilter",
        mode: "usages",
        matches: [
          {
            path: "demo-console/src/main/java/com/demo/DatabaseService.java",
            name: "DatabaseService.java",
            line: 311,
            lineText: "activeRules = sessionSearchFilter.resolveActiveRules(rules);",
            matchStart: 34,
            matchEnd: 52,
            isDeclaration: false,
          },
          {
            path: "demo-console/src/test/java/com/demo/SessionSearchFilterTest.java",
            name: "SessionSearchFilterTest.java",
            line: 55,
            lineText: 'filter.resolveActiveRules(mysqlRules, "SESSION_ID"),',
            matchStart: 7,
            matchEnd: 25,
            isDeclaration: false,
          },
        ],
        onChoose: () => {},
        onClose: () => {},
      }),
    );

    expect(html).toContain("resolveActiveRules");
    expect(html).toContain("2 个用法");
    expect(html).toContain("DatabaseService.java");
    expect(html).toContain("311");
    expect(html).toContain("SessionSearchFilterTest.java");
    expect(html).toContain("review-row-test");
    expect(html.match(/data-test-file="true"/g)).toHaveLength(1);
  });
});

describe("referenceAt hoverOnly parity", () => {
  const javaSource = "app/src/main/java/com/example/OrderService.java";
  const javaLines = [
    "package com.example;",
    "import com.example.model.Order;",
    "import static com.example.Constants.DEFAULT_LIMIT;",
    "public class OrderService {",
    "    public enum Status { OPEN, CLOSED; }",
    "    private final OrderRepository repo;",
    "    // Order.findAll() should be ignored",
    '    private String label = "OrderService.process(Status.OPEN)";',
    '    private String block = """',
    "        Order.fakeCall();",
    '        """;',
    "    public Order process(Order input) {",
    "        Status st = Status.OPEN;",
    "        int lim = DEFAULT_LIMIT;",
    "        int x = UNKNOWN_CONST;",
    "        var fn = repo::save;",
    "        return repo.save(input);",
    "    }",
    "}",
  ];

  const cases: Array<{ label: string; lineIdx: number; token: string; expectHit: boolean }> = [
    { label: "import type", lineIdx: 1, token: "Order", expectHit: true },
    { label: "static import constant", lineIdx: 2, token: "DEFAULT_LIMIT", expectHit: true },
    { label: "keyword public", lineIdx: 3, token: "public", expectHit: false },
    { label: "keyword return", lineIdx: 16, token: "return", expectHit: false },
    { label: "type declaration", lineIdx: 3, token: "OrderService", expectHit: true },
    { label: "nested enum type", lineIdx: 4, token: "Status", expectHit: true },
    { label: "field type", lineIdx: 5, token: "OrderRepository", expectHit: true },
    { label: "line comment token", lineIdx: 6, token: "Order", expectHit: false },
    { label: "string literal token", lineIdx: 7, token: "OrderService", expectHit: false },
    { label: "text block token", lineIdx: 9, token: "Order", expectHit: false },
    { label: "method declaration", lineIdx: 11, token: "process", expectHit: true },
    { label: "parameter type", lineIdx: 11, token: "Order", expectHit: true },
    { label: "qualified constant", lineIdx: 12, token: "OPEN", expectHit: true },
    { label: "static imported constant", lineIdx: 13, token: "DEFAULT_LIMIT", expectHit: true },
    { label: "unqualified unknown constant", lineIdx: 14, token: "UNKNOWN_CONST", expectHit: false },
    { label: "method reference", lineIdx: 15, token: "save", expectHit: true },
    { label: "instance method call", lineIdx: 16, token: "save", expectHit: true },
    { label: "local variable", lineIdx: 16, token: "input", expectHit: false },
  ];

  it("matches full resolution on null/non-null and [start, end] across all Java constructs", () => {
    for (const c of cases) {
      const line = javaLines[c.lineIdx];
      const offset = line.indexOf(c.token) + 1;
      const full = referenceAt(line, offset, javaSource, javaLines, c.lineIdx);
      const hover = referenceAt(line, offset, javaSource, javaLines, c.lineIdx, { hoverOnly: true });
      expect(Boolean(full), c.label).toBe(c.expectHit);
      expect(Boolean(hover), c.label).toBe(c.expectHit);
      if (full && hover) {
        expect(hover.start, c.label).toBe(full.start);
        expect(hover.end, c.label).toBe(full.end);
      }
    }
  });

  it("matches full resolution for TS imports and quoted file paths", () => {
    const tsSource = "web/src/ui/View.tsx";
    const tsLines = [
      'import { Helper } from "../lib/Helper";',
      'const p = "./config.json";',
      "const x = Helper;",
    ];
    for (const [lineIdx, token] of [
      [0, "../lib/Helper"],
      [0, "Helper"],
      [1, "./config.json"],
      [2, "Helper"],
    ] as const) {
      const line = tsLines[lineIdx];
      const offset = line.indexOf(token) + 1;
      const full = referenceAt(line, offset, tsSource, tsLines, lineIdx);
      const hover = referenceAt(line, offset, tsSource, tsLines, lineIdx, { hoverOnly: true });
      expect(hover).not.toBeNull();
      expect(hover?.start).toBe(full?.start);
      expect(hover?.end).toBe(full?.end);
    }
  });
});

describe("maskJavaSource", () => {
  function referenceMask(text: string): string {
    const out: string[] = [];
    const blank = (ch: string) => (ch === "\n" ? "\n" : " ");
    let i = 0;
    while (i < text.length) {
      const ch = text[i];
      const next = text[i + 1];
      if (ch === "/" && next === "/") {
        while (i < text.length && text[i] !== "\n") {
          out.push(" ");
          i += 1;
        }
      } else if (ch === "/" && next === "*") {
        out.push("  ");
        i += 2;
        while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
          out.push(blank(text[i]));
          i += 1;
        }
        if (i < text.length) {
          out.push("  ");
          i += 2;
        }
      } else if (ch === '"' && next === '"' && text[i + 2] === '"') {
        out.push("   ");
        i += 3;
        while (i < text.length && !(text[i] === '"' && text[i + 1] === '"' && text[i + 2] === '"')) {
          if (text[i] === "\\" && i + 1 < text.length) {
            out.push(" ", blank(text[i + 1]));
            i += 2;
          } else {
            out.push(blank(text[i]));
            i += 1;
          }
        }
        if (i < text.length) {
          out.push("   ");
          i += 3;
        }
      } else if (ch === '"' || ch === "'") {
        out.push(" ");
        i += 1;
        while (i < text.length && text[i] !== ch && text[i] !== "\n") {
          if (text[i] === "\\" && i + 1 < text.length) {
            out.push(" ", blank(text[i + 1]));
            i += 2;
          } else {
            out.push(" ");
            i += 1;
          }
        }
        if (i < text.length && text[i] === ch) {
          out.push(" ");
          i += 1;
        }
      } else {
        out.push(ch);
        i += 1;
      }
    }
    return out.join("");
  }

  it("matches the character-by-character reference across edge cases", () => {
    const samples = [
      "int a = 10 / 2;",
      'String s = "nested \'single\' and \\"escaped\\" quotes"; char c = \'\\"\';',
      'String tb = """\n  line1 \\"\\"\\"\n  class Fake {}\n""";\nint ok = 1;',
      "/* block\r\n * comment /* nested? */\r\nint x = 2; // tail comment\r\n",
      'String unterminated = "abc\\',
      "/* unterminated block\nstill comment",
      'String unterminatedBlock = """\n  no closing',
      'String escapedNewline = "abc\\\ndef"; int after = 3;',
      "int x = 1; // EOF comment without newline",
    ];
    for (const sample of samples) {
      const actual = maskJavaSource(sample);
      const expected = referenceMask(sample);
      expect(actual).toBe(expected);
      expect(actual.length).toBe(sample.length);
    }
  });
});

describe("plainOffsetInElement", () => {
  interface SimpleNode {
    nodeType: number;
    nodeValue?: string;
    childNodes: SimpleNode[];
    parentNode: SimpleNode | null;
    contains(target: SimpleNode): boolean;
  }

  function makeNode(nodeType: number, nodeValue?: string): SimpleNode {
    const node: SimpleNode = {
      nodeType,
      nodeValue,
      childNodes: [],
      parentNode: null,
      contains(target: SimpleNode) {
        let cur: SimpleNode | null = target;
        while (cur) {
          if (cur === node) return true;
          cur = cur.parentNode;
        }
        return false;
      },
    };
    return node;
  }

  function append(parent: SimpleNode, child: SimpleNode): SimpleNode {
    child.parentNode = parent;
    parent.childNodes.push(child);
    return child;
  }

  it("computes offsets across nested spans, element child offsets, and invalid targets", () => {
    const root = makeNode(1);
    const span1 = append(root, makeNode(1));
    const t1 = append(span1, makeNode(3, "public "));
    const span2 = append(root, makeNode(1));
    const inner = append(span2, makeNode(1));
    const t2 = append(inner, makeNode(3, "Foo"));
    const t3 = append(root, makeNode(3, ".bar()"));

    const outside = makeNode(3, "outside");

    const asElement = (n: SimpleNode) => n as unknown as Element;
    const asNode = (n: SimpleNode) => n as unknown as Node;

    expect(plainOffsetInElement(asElement(root), asNode(t1), 0)).toBe(0);
    expect(plainOffsetInElement(asElement(root), asNode(t1), 4)).toBe(4);
    expect(plainOffsetInElement(asElement(root), asNode(t2), 2)).toBe(9);
    expect(plainOffsetInElement(asElement(root), asNode(t3), 3)).toBe(13);

    // Element node offsets count all text inside preceding childNodes
    expect(plainOffsetInElement(asElement(root), asNode(root), 0)).toBe(0);
    expect(plainOffsetInElement(asElement(root), asNode(root), 1)).toBe(7);
    expect(plainOffsetInElement(asElement(root), asNode(root), 2)).toBe(10);
    expect(plainOffsetInElement(asElement(root), asNode(root), 3)).toBe(16);
    expect(plainOffsetInElement(asElement(root), asNode(span2), 0)).toBe(7);
    expect(plainOffsetInElement(asElement(root), asNode(span2), 1)).toBe(10);

    // Invalid offsets / detached nodes return null
    expect(plainOffsetInElement(asElement(root), asNode(outside), 0)).toBeNull();
    expect(plainOffsetInElement(asElement(root), asNode(t1), -1)).toBeNull();
    expect(plainOffsetInElement(asElement(root), asNode(t1), 99)).toBeNull();
    expect(plainOffsetInElement(asElement(root), asNode(root), 99)).toBeNull();
  });
});

describe("Java external deps, wildcards, and decompiled .class files", () => {
  const jarClassSource = "jar:/repo/example-dep-1.0.jar!com/example/dep/WidgetParam.class";
  const lines = [
    "package com.example.dep;",
    "import com.example.common.*;",
    "import com.example.options.RenderOption;",
    "public class WidgetParam {",
    "    private WidgetMode mode;",
    "    private RenderOption option;",
    "    public void check() {",
    "        var m = WidgetMode.FAST;",
    "        RenderOption.normalize(option);",
    "    }",
    "}",
  ];

  const atLine = (lineIdx: number, token: string) => {
    const line = lines[lineIdx];
    return referenceAt(line, line.indexOf(token) + 1, jarClassSource, lines, lineIdx);
  };

  it("attaches externalDep with explicit package or extraPackages inside .class files", () => {
    expect(atLine(4, "WidgetMode")).toMatchObject({
      typeName: "WidgetMode",
      externalDep: {
        ecosystem: "jvm",
        specifier: "WidgetMode",
        symbol: "WidgetMode",
        extraPackages: ["com/example/dep", "com/example/common"],
      },
    });
    expect(atLine(5, "RenderOption")).toMatchObject({
      typeName: "RenderOption",
      targetPath: "com/example/options/RenderOption",
      externalDep: {
        ecosystem: "jvm",
        specifier: "com/example/options/RenderOption",
        symbol: "RenderOption",
      },
    });
    expect(atLine(7, "FAST")).toMatchObject({
      typeName: "WidgetMode",
      member: "FAST",
      externalDep: {
        ecosystem: "jvm",
        specifier: "WidgetMode",
        symbol: "FAST",
        extraPackages: ["com/example/dep", "com/example/common"],
      },
    });
    expect(atLine(8, "normalize")).toMatchObject({
      typeName: "RenderOption",
      member: "normalize",
      methodKind: "call",
      externalDep: {
        ecosystem: "jvm",
        specifier: "com/example/options/RenderOption",
        symbol: "normalize",
      },
    });
  });
});

describe("Rust navigation", () => {
  const rsSource = "src-tauri/src/acp/client.rs";
  const rsLines = [
    "pub mod helper;",
    "use serde::{Serialize, Deserialize as De};",
    "use tokio::sync::{",
    "    Mutex,",
    "    mpsc::Sender,",
    "};",
    "use crate::git_ops::discover_repositories;",
    "use super::types::SessionInfo;",
    "fn demo<'a>(input: &'a str) -> std::collections::HashMap<String, De> {",
    "    let _ = serde_json::from_str::<De>(input);",
    "    let _ = tokio::time::sleep(dur);",
    "    let _ = Mutex::new(1);",
    "    let _ = discover_repositories(cwd);",
    "    let _ = crate::git_ops::discover_repositories(cwd);",
    "    let _ = LocalEnum::Variant;",
    '    // serde_json::from_str("tokio::time::sleep")',
    '    let s = "serde::Deserialize";',
    "    let _ = SessionInfo::default();",
    "}",
  ];

  const atLine = (lineIdx: number, token: string, nth = 0) => {
    const line = rsLines[lineIdx];
    let from = -1;
    for (let i = 0; i <= nth; i += 1) from = line.indexOf(token, from + 1);
    return referenceAt(line, from + 1, rsSource, rsLines, lineIdx);
  };

  it("resolves mod declarations and crate/super local paths to workspace files", () => {
    const modRef = atLine(0, "helper")!;
    expect(modRef.targetPath).toBe("src-tauri/src/acp/client/helper");
    expect(modRef.externalDep).toBeUndefined();
    expect(matchingFiles(modRef, [file("src-tauri/src/acp/client/helper.rs")]).map((e) => e.path)).toEqual([
      "src-tauri/src/acp/client/helper.rs",
    ]);

    const useLocal = atLine(6, "discover_repositories")!;
    expect(useLocal).toMatchObject({
      targetPath: "src-tauri/src/git_ops/discover_repositories",
      query: "src-tauri/src/git_ops",
      member: "discover_repositories",
    });
    expect(useLocal.externalDep).toBeUndefined();
    expect(matchingFiles(useLocal, [file("src-tauri/src/git_ops.rs")]).map((e) => e.path)).toEqual([
      "src-tauri/src/git_ops.rs",
    ]);

    const callLocal = atLine(12, "discover_repositories")!;
    expect(callLocal).toMatchObject({
      targetPath: "src-tauri/src/git_ops/discover_repositories",
      member: "discover_repositories",
    });

    const qualLocal = atLine(13, "git_ops")!;
    expect(qualLocal.targetPath).toBe("src-tauri/src/git_ops");
    expect(atLine(13, "crate")).toBeNull();

    const superRef = atLine(7, "SessionInfo")!;
    expect(superRef.targetPath).toBe("src-tauri/src/acp/types/SessionInfo");
    expect(matchingFiles(superRef, [file("src-tauri/src/acp/types.rs")]).map((e) => e.path)).toEqual([
      "src-tauri/src/acp/types.rs",
    ]);
  });

  it("resolves single-line and multi-line use statements, aliases, and qualified external crates", () => {
    expect(atLine(1, "serde")).toMatchObject({
      externalDep: { ecosystem: "rust", specifier: "serde" },
    });
    expect(atLine(1, "Serialize")).toMatchObject({
      externalDep: { ecosystem: "rust", specifier: "serde::Serialize", symbol: "Serialize" },
    });
    expect(atLine(1, "Deserialize")).toMatchObject({
      externalDep: { ecosystem: "rust", specifier: "serde::Deserialize", symbol: "Deserialize" },
    });
    expect(atLine(1, "De")).toMatchObject({
      externalDep: { ecosystem: "rust", specifier: "serde::Deserialize", symbol: "Deserialize" },
    });
    expect(atLine(3, "Mutex")).toMatchObject({
      externalDep: { ecosystem: "rust", specifier: "tokio::sync::Mutex", symbol: "Mutex" },
    });
    expect(atLine(4, "Sender")).toMatchObject({
      externalDep: { ecosystem: "rust", specifier: "tokio::sync::mpsc::Sender", symbol: "Sender" },
    });

    // Lifetimes on the same line do not break parsing of std::collections::HashMap or De
    expect(atLine(8, "HashMap")).toMatchObject({
      externalDep: { ecosystem: "rust", specifier: "std::collections::HashMap", symbol: "HashMap" },
    });
    expect(atLine(8, "De")).toMatchObject({
      externalDep: { ecosystem: "rust", specifier: "serde::Deserialize", symbol: "Deserialize" },
    });

    expect(atLine(9, "serde_json")).toMatchObject({
      externalDep: { ecosystem: "rust", specifier: "serde_json" },
    });
    expect(atLine(9, "from_str")).toMatchObject({
      externalDep: { ecosystem: "rust", specifier: "serde_json::from_str", symbol: "from_str" },
    });
    expect(atLine(10, "sleep")).toMatchObject({
      externalDep: { ecosystem: "rust", specifier: "tokio::time::sleep", symbol: "sleep" },
    });
    expect(atLine(11, "Mutex")).toMatchObject({
      externalDep: { ecosystem: "rust", specifier: "tokio::sync::Mutex", symbol: "Mutex" },
    });
    expect(atLine(11, "new")).toMatchObject({
      externalDep: { ecosystem: "rust", specifier: "tokio::sync::Mutex::new", symbol: "new" },
    });
  });

  it("ignores unimported PascalCase paths, keywords, comments, and strings", () => {
    expect(atLine(14, "LocalEnum")).toBeNull();
    expect(atLine(14, "Variant")).toBeNull();
    expect(atLine(15, "from_str")).toBeNull();
    expect(atLine(16, "Deserialize")).toBeNull();
    expect(atLine(8, "fn")).toBeNull();
  });
});

describe("Python navigation", () => {
  const pySource = "pkg/sub/service.py";
  const pyLines = [
    "import requests",
    "import urllib.parse as urlparse",
    "from fastapi import FastAPI",
    "from .utils import helper as run_helper",
    "from ..core.db import (",
    "    Session,",
    ")",
    "app = FastAPI()",
    "resp = requests.get(url)",
    "joined = urlparse.urljoin(base, path)",
    "out = run_helper(Session)",
    '# requests.get("ignored")',
    'text = "requests.get"',
  ];

  const atLine = (lineIdx: number, token: string) => {
    const line = pyLines[lineIdx];
    return referenceAt(line, line.indexOf(token) + 1, pySource, pyLines, lineIdx);
  };

  it("resolves imports, aliases, module.attr, and relative workspace modules", () => {
    expect(atLine(0, "requests")).toMatchObject({
      targetPath: "requests",
      externalDep: { ecosystem: "python", specifier: "requests" },
    });
    expect(atLine(1, "parse")).toMatchObject({
      externalDep: { ecosystem: "python", specifier: "urllib.parse" },
    });
    expect(atLine(1, "urlparse")).toMatchObject({
      externalDep: { ecosystem: "python", specifier: "urllib.parse" },
    });
    expect(atLine(2, "FastAPI")).toMatchObject({
      externalDep: { ecosystem: "python", specifier: "fastapi", symbol: "FastAPI" },
    });
    expect(atLine(7, "FastAPI")).toMatchObject({
      externalDep: { ecosystem: "python", specifier: "fastapi", symbol: "FastAPI" },
    });
    expect(atLine(8, "requests")).toMatchObject({
      externalDep: { ecosystem: "python", specifier: "requests" },
    });
    expect(atLine(8, "get")).toMatchObject({
      externalDep: { ecosystem: "python", specifier: "requests", symbol: "get" },
    });
    expect(atLine(9, "urljoin")).toMatchObject({
      externalDep: { ecosystem: "python", specifier: "urllib.parse", symbol: "urljoin" },
    });

    // Relative imports resolve locally without externalDep
    const relMod = atLine(3, "utils")!;
    expect(relMod.targetPath).toBe("pkg/sub/utils");
    expect(relMod.externalDep).toBeUndefined();
    expect(matchingFiles(relMod, [file("pkg/sub/utils.py")]).map((e) => e.path)).toEqual(["pkg/sub/utils.py"]);

    const relSym = atLine(10, "run_helper")!;
    expect(relSym).toMatchObject({ targetPath: "pkg/sub/utils", member: "helper" });
    expect(relSym.externalDep).toBeUndefined();

    const parentSym = atLine(10, "Session")!;
    expect(parentSym).toMatchObject({ targetPath: "pkg/core/db", member: "Session" });
    expect(parentSym.externalDep).toBeUndefined();
    expect(matchingFiles(parentSym, [file("pkg/core/db/__init__.py")]).map((e) => e.path)).toEqual([
      "pkg/core/db/__init__.py",
    ]);

    // Comments and strings are ignored
    expect(atLine(11, "get")).toBeNull();
    expect(atLine(12, "get")).toBeNull();
  });
});

describe("TypeScript/JS bare npm package navigation", () => {
  const tsSource = "src/ui/App.tsx";
  const tsLines = [
    'import { create as createStore } from "zustand";',
    'import { invoke } from "@tauri-apps/api/core";',
    'import hljs from "highlight.js/lib/common";',
    'const lodash = require("lodash/merge");',
    'const mime = "application/json";',
    'const url = "https://example.com/lib.js";',
    "const useStore = createStore(() => ({}));",
    "invoke('ping');",
    "hljs.highlightAuto(code);",
    "lodash({}, {});",
    "// createStore() in comment",
  ];

  const atLine = (lineIdx: number, token: string) => {
    const line = tsLines[lineIdx];
    return referenceAt(line, line.indexOf(token) + 1, tsSource, tsLines, lineIdx);
  };

  it("resolves bare package strings, imported identifiers, aliases, and require()", () => {
    expect(atLine(0, "zustand")).toMatchObject({
      externalDep: { ecosystem: "node", specifier: "zustand" },
    });
    expect(atLine(0, "create")).toMatchObject({
      externalDep: { ecosystem: "node", specifier: "zustand", symbol: "create" },
    });
    expect(atLine(0, "createStore")).toMatchObject({
      externalDep: { ecosystem: "node", specifier: "zustand", symbol: "create" },
    });
    expect(atLine(6, "createStore")).toMatchObject({
      externalDep: { ecosystem: "node", specifier: "zustand", symbol: "create" },
    });
    expect(atLine(1, "@tauri-apps/api/core")).toMatchObject({
      externalDep: { ecosystem: "node", specifier: "@tauri-apps/api/core" },
    });
    expect(atLine(7, "invoke")).toMatchObject({
      externalDep: { ecosystem: "node", specifier: "@tauri-apps/api/core", symbol: "invoke" },
    });
    expect(atLine(2, "highlight.js/lib/common")).toMatchObject({
      externalDep: { ecosystem: "node", specifier: "highlight.js/lib/common" },
    });
    expect(atLine(8, "hljs")).toMatchObject({
      externalDep: { ecosystem: "node", specifier: "highlight.js/lib/common", symbol: "hljs" },
    });
    expect(atLine(3, "lodash/merge")).toMatchObject({
      externalDep: { ecosystem: "node", specifier: "lodash/merge" },
    });
    expect(atLine(9, "lodash")).toMatchObject({
      externalDep: { ecosystem: "node", specifier: "lodash/merge" },
    });
    expect(atLine(4, "application/json")).toBeNull();
    expect(atLine(5, "https://example.com/lib.js")).toBeNull();
    expect(atLine(10, "createStore")).toBeNull();
  });
});

describe("Go navigation", () => {
  const goSource = "cmd/server/main.go";
  const goLines = [
    "package main",
    'import "net/http"',
    "import (",
    '    "context"',
    '    gin "github.com/example/gin/v2"',
    ")",
    "func main() {",
    '    msg := "net/http"',
    "    ctx := context.Background()",
    "    r := gin.Default()",
    "    _ = http.ListenAndServe(addr, r)",
    "    // http.ListenAndServe(addr, nil)",
    "}",
  ];

  const atLine = (lineIdx: number, token: string) => {
    const line = goLines[lineIdx];
    return referenceAt(line, line.indexOf(token) + 1, goSource, goLines, lineIdx);
  };

  it("resolves single and grouped imports as well as pkg.Symbol references", () => {
    expect(atLine(1, "net/http")).toMatchObject({
      externalDep: { ecosystem: "go", specifier: "net/http" },
    });
    expect(atLine(3, "context")).toMatchObject({
      externalDep: { ecosystem: "go", specifier: "context" },
    });
    expect(atLine(4, "github.com/example/gin/v2")).toMatchObject({
      externalDep: { ecosystem: "go", specifier: "github.com/example/gin/v2" },
    });
    expect(atLine(4, "gin")).toMatchObject({
      externalDep: { ecosystem: "go", specifier: "github.com/example/gin/v2" },
    });
    expect(atLine(8, "Background")).toMatchObject({
      externalDep: { ecosystem: "go", specifier: "context", symbol: "Background" },
    });
    expect(atLine(9, "gin")).toMatchObject({
      externalDep: { ecosystem: "go", specifier: "github.com/example/gin/v2" },
    });
    expect(atLine(9, "Default")).toMatchObject({
      externalDep: { ecosystem: "go", specifier: "github.com/example/gin/v2", symbol: "Default" },
    });
    expect(atLine(10, "http")).toMatchObject({
      externalDep: { ecosystem: "go", specifier: "net/http" },
    });
    expect(atLine(10, "ListenAndServe")).toMatchObject({
      externalDep: { ecosystem: "go", specifier: "net/http", symbol: "ListenAndServe" },
    });
    // Non-import strings and comments ignored
    expect(atLine(7, "net/http")).toBeNull();
    expect(atLine(11, "ListenAndServe")).toBeNull();
  });
});

describe("declarationLineForLanguage", () => {
  it("locates Rust, Python, TypeScript, Go, and Java declarations", () => {
    const rustSrc = [
      "fn private_helper() {}",
      "pub async fn sleep(dur: Duration) {}",
      "pub(crate) struct Mutex<T>(T);",
      "macro_rules! json {",
      "    () => {};",
      "}",
    ].join("\n");
    expect(declarationLineForLanguage(rustSrc, "rust", "sleep")).toBe(2);
    expect(declarationLineForLanguage(rustSrc, "rust", "Mutex")).toBe(3);
    expect(declarationLineForLanguage(rustSrc, "rust", "json")).toBe(4);
    expect(declarationLineForLanguage(rustSrc, "rust", "private_helper")).toBe(1);

    const pySrc = [
      "DEFAULT_TIMEOUT = 30",
      "class FastAPI:",
      "    async def get(self, path):",
      "        pass",
      "def urljoin(base, url):",
      "    return base",
    ].join("\n");
    expect(declarationLineForLanguage(pySrc, "python", "DEFAULT_TIMEOUT")).toBe(1);
    expect(declarationLineForLanguage(pySrc, "python", "FastAPI")).toBe(2);
    expect(declarationLineForLanguage(pySrc, "python", "get")).toBe(3);
    expect(declarationLineForLanguage(pySrc, "python", "urljoin")).toBe(5);

    const tsSrc = [
      "const internal = 1;",
      "export interface StoreApi<T> {}",
      "export const create = () => {};",
      "export default function Widget() {}",
    ].join("\n");
    expect(declarationLineForLanguage(tsSrc, "typescript", "StoreApi")).toBe(2);
    expect(declarationLineForLanguage(tsSrc, "typescript", "create")).toBe(3);
    expect(declarationLineForLanguage(tsSrc, "tsx", "Widget")).toBe(4);
    expect(declarationLineForLanguage(tsSrc, "typescript", "internal")).toBe(1);

    const goSrc = [
      "package http",
      "const (",
      "    StatusOK = 200",
      ")",
      "type Server struct {}",
      "func (s *Server) ListenAndServe() error { return nil }",
      "func HandleFunc(pattern string) {}",
    ].join("\n");
    expect(declarationLineForLanguage(goSrc, "go", "StatusOK")).toBe(3);
    expect(declarationLineForLanguage(goSrc, "go", "Server")).toBe(5);
    expect(declarationLineForLanguage(goSrc, "go", "ListenAndServe")).toBe(6);
    expect(declarationLineForLanguage(goSrc, "go", "HandleFunc")).toBe(7);

    const javaSrc = [
      "public class WidgetParam {",
      "    public void apply() {}",
      "}",
    ].join("\n");
    expect(declarationLineForLanguage(javaSrc, "java", "WidgetParam")).toBe(1);
    expect(declarationLineForLanguage(javaSrc, "java", "apply", "WidgetParam")).toBe(2);
  });
});

describe("lookupExternalDependency", () => {
  it("shares in-flight requests, releases settled source content, and retries null/error results", async () => {
    clearJavaLookups();
    let calls = 0;
    const hit = {
      path: "external:/cache/serde/src/lib.rs",
      content: {
        path: "external:/cache/serde/src/lib.rs",
        name: "lib.rs",
        size: 10,
        isBinary: false,
        isImage: false,
        truncated: false,
        content: "pub trait Deserialize {}",
        mediaType: null,
        imageData: null,
        language: "rust",
      },
      line: 1,
    };
    const query = { ecosystem: "rust" as const, specifier: "serde::Deserialize", symbol: "Deserialize" };
    await expect(
      lookupExternalDependency("/w", query, "src", async () => {
        calls += 1;
        throw new Error("boom");
      }),
    ).rejects.toThrow();
    await Promise.resolve();
    expect(
      await lookupExternalDependency("/w", query, "src", async () => {
        calls += 1;
        return null;
      }),
    ).toBeNull();
    await Promise.resolve();
    const [a, b] = await Promise.all([
      lookupExternalDependency("/w", query, "src", async () => {
        calls += 1;
        return hit;
      }),
      lookupExternalDependency("/w", query, "src", async () => {
        calls += 1;
        return hit;
      }),
    ]);
    expect(a).toBe(hit);
    expect(b).toBe(hit);
    expect(calls).toBe(3);
    const updated = { ...hit, line: 3, content: { ...hit.content, content: "\n\npub trait Deserialize {}" } };
    const next = await lookupExternalDependency("/w", query, "src", async () => {
      calls += 1;
      return updated;
    });
    expect(next).toBe(updated);
    expect(calls).toBe(4);
    clearJavaLookups();
    await lookupExternalDependency("/w", query, "src", async () => {
      calls += 1;
      return hit;
    });
    expect(calls).toBe(5);
  });
});

describe("relative navigation within dependency sources", () => {
  it.each([
    ['import { run } from "./helpers.js";', "./helpers.js", "external:/cache/demo/index.d.ts", "external:/cache/demo/helpers.d.ts"],
    ["from .helpers import run", "run", "external:/cache/demo/__init__.py", "external:/cache/demo/helpers.py"],
    ["use crate::helpers::Run;", "Run", "external:/cache/demo/src/lib.rs", "external:/cache/demo/src/helpers.rs"],
    ['import { run } from "./helpers.js";', "./helpers.js", "node_modules/demo/index.d.ts", "node_modules/demo/helpers.d.ts"],
    ["from .helpers import run", "run", ".venv/lib/site-packages/demo/__init__.py", ".venv/lib/site-packages/demo/helpers.py"],
  ])("opens a dependency's relative module: %s", async (line, token, source, target) => {
    const ref = at(line, token, source)!;
    expect(ref).not.toBeNull();
    const data = { path: target, name: target.split("/").pop()!, size: 1, content: "source", isBinary: false, isImage: false, truncated: false, mediaType: null, imageData: null, language: null };
    const attempted: string[] = [];
    const resolved = await readRelativeFileReference("/workspace", ref, async (_, path) => {
      attempted.push(path);
      if (path !== target) throw new Error("not found");
      return data;
    });
    expect(resolved?.content).toBe(data);
    expect(resolved?.path).toBe(target);
    expect(attempted.every(path => path.startsWith(target.slice(0, target.lastIndexOf("/") + 1)))).toBe(true);
  });

  it("keeps the external root boundary when normalizing parent imports", () => {
    expect(normalizeRelativePath("external:/cache/demo", "../shared")).toBe("external:/cache/shared");
    expect(normalizeRelativePath("external:/cache", "../../escape")).toBeNull();
  });

  it("stops probing dependency candidates when the user leaves the source file", async () => {
    const ref = at('import { run } from "./helpers";', "./helpers", "external:/cache/demo/index.d.ts")!;
    let current = true;
    let calls = 0;
    const result = await readRelativeFileReference("/workspace", ref, async () => {
      calls++;
      current = false;
      throw new Error("not found");
    }, () => current);
    expect(result).toBeNull();
    expect(calls).toBe(1);
  });
});

describe("hoverOnly parity across all 5 languages", () => {
  it("matches full resolution on null/non-null and [start, end] for Rust, Python, TS, and Go", () => {
    const samples: Array<{
      source: string;
      lines: string[];
      checks: Array<{ lineIdx: number; token: string; expectHit: boolean }>;
    }> = [
      {
        source: "src/lib.rs",
        lines: [
          "use serde::Deserialize;",
          "fn run() { let _ = serde_json::from_str::<Deserialize>(s); }",
        ],
        checks: [
          { lineIdx: 0, token: "Deserialize", expectHit: true },
          { lineIdx: 1, token: "from_str", expectHit: true },
          { lineIdx: 1, token: "Deserialize", expectHit: true },
          { lineIdx: 1, token: "let", expectHit: false },
        ],
      },
      {
        source: "app/main.py",
        lines: ["import requests", "r = requests.get(u)"],
        checks: [
          { lineIdx: 0, token: "requests", expectHit: true },
          { lineIdx: 1, token: "get", expectHit: true },
          { lineIdx: 0, token: "import", expectHit: false },
        ],
      },
      {
        source: "src/App.tsx",
        lines: ['import { create } from "zustand";', "const s = create();"],
        checks: [
          { lineIdx: 0, token: "zustand", expectHit: true },
          { lineIdx: 0, token: "create", expectHit: true },
          { lineIdx: 1, token: "create", expectHit: true },
          { lineIdx: 1, token: "const", expectHit: false },
        ],
      },
      {
        source: "main.go",
        lines: ['import "net/http"', "func f() { http.Get(u) }"],
        checks: [
          { lineIdx: 0, token: "net/http", expectHit: true },
          { lineIdx: 1, token: "http", expectHit: true },
          { lineIdx: 1, token: "Get", expectHit: true },
          { lineIdx: 1, token: "func", expectHit: false },
        ],
      },
    ];

    for (const s of samples) {
      for (const c of s.checks) {
        const line = s.lines[c.lineIdx];
        const offset = line.indexOf(c.token) + 1;
        const full = referenceAt(line, offset, s.source, s.lines, c.lineIdx);
        const hover = referenceAt(line, offset, s.source, s.lines, c.lineIdx, { hoverOnly: true });
        expect(Boolean(full), `${s.source}:${c.token}`).toBe(c.expectHit);
        expect(Boolean(hover), `${s.source}:${c.token}`).toBe(c.expectHit);
        if (full && hover) {
          expect(hover.start).toBe(full.start);
          expect(hover.end).toBe(full.end);
        }
      }
    }
  });
});

describe("fast O(1) Java hoverOnly path (cold cache)", () => {
  it("handles a 5,000-line Java file on cold cache without full-file masking", () => {
    clearJavaLookups();
    const lines: string[] = [
      "package com.example.big;",
      "import com.example.service.ArchiveService;",
      "public class BigService {",
    ];
    for (let i = 0; i < 4950; i += 1) {
      lines.push(`    private int field_${i} = ${i}; // ArchiveService comment`);
    }
    lines.push(
      "    /**",
      "     * ArchiveService.archive() in javadoc",
      "     */",
      '    private String sql = """',
      "        ArchiveService.fakeCall();",
      '        """;',
      "    public void run(",
      "        ArchiveService svc",
      "    ) {",
      "        svc.archive(1, 2);",
      "    }",
      "}",
    );

    const source = "app/src/main/java/com/example/big/BigService.java";
    const javadocLine = lines.length - 11;
    const textBlockLine = lines.length - 8;
    const declLine = lines.length - 6;
    const paramLine = lines.length - 5;
    const callLine = lines.length - 3;

    const startMs = performance.now();
    // Comments & text blocks rejected on cold cache
    expect(referenceAt(lines[javadocLine], lines[javadocLine].indexOf("ArchiveService") + 1, source, lines, javadocLine, { hoverOnly: true })).toBeNull();
    expect(referenceAt(lines[textBlockLine], lines[textBlockLine].indexOf("ArchiveService") + 1, source, lines, textBlockLine, { hoverOnly: true })).toBeNull();
    expect(referenceAt(lines[10], lines[10].indexOf("ArchiveService") + 1, source, lines, 10, { hoverOnly: true })).toBeNull();

    // Multi-line method declaration, parameter type, and call all detected cleanly on cold cache
    const declRef = referenceAt(lines[declLine], lines[declLine].indexOf("run") + 1, source, lines, declLine, { hoverOnly: true });
    expect(declRef).toMatchObject({ methodKind: "declaration", member: "run" });

    const paramRef = referenceAt(lines[paramLine], lines[paramLine].indexOf("ArchiveService") + 1, source, lines, paramLine, { hoverOnly: true });
    expect(paramRef).toMatchObject({ typeName: "ArchiveService" });

    const callRef = referenceAt(lines[callLine], lines[callLine].indexOf("archive") + 1, source, lines, callLine, { hoverOnly: true });
    expect(callRef).toMatchObject({ methodKind: "call", member: "archive" });
    const elapsedMs = performance.now() - startMs;
    expect(elapsedMs).toBeLessThan(50);
  });
});

describe("scoped Java & Kotlin variable type inference", () => {
  const source = "app/src/main/java/com/example/ImportExecutor.java";

  const atLine = (lines: readonly string[], lineIdx: number, token: string, filePath = source, nth = 0) => {
    const line = lines[lineIdx];
    let from = -1;
    for (let i = 0; i <= nth; i += 1) from = line.indexOf(token, from + 1);
    return referenceAt(line, from + 1, filePath, lines, lineIdx);
  };

  it("isolates local variables across sibling methods and closed sibling blocks", () => {
    const lines = [
      "package com.example;",
      "import com.example.service.ArchiveService;",
      "import com.example.service.AlphaEngine;",
      "import com.example.service.BetaEngine;",
      "public class ImportExecutor {",
      "    private ArchiveService engine;",
      "    void firstMethod() {",
      "        AlphaEngine engine = new AlphaEngine();",
      "        engine.start();",
      "    }",
      "    void secondMethod() {",
      "        if (true) {",
      "            BetaEngine scoped = new BetaEngine();",
      "            scoped.run();",
      "        }",
      "        engine.archive();",
      "        scoped.run();",
      "    }",
      "}",
    ];

    expect(atLine(lines, 8, "start")).toMatchObject({
      typeName: "AlphaEngine",
      targetPath: "com/example/service/AlphaEngine",
      callKind: "instance",
      arity: 0,
    });
    expect(atLine(lines, 13, "run")).toMatchObject({
      typeName: "BetaEngine",
      targetPath: "com/example/service/BetaEngine",
    });
    // Must resolve to class field ArchiveService, NOT AlphaEngine leaked from firstMethod!
    expect(atLine(lines, 15, "archive")).toMatchObject({
      typeName: "ArchiveService",
      targetPath: "com/example/service/ArchiveService",
    });
    // Closed `if` block variable `scoped` must NOT leak after `}`!
    const leaked = atLine(lines, 16, "run")!;
    expect(leaked.methodKind).toBe("call");
    expect(leaked.typeName).toBeUndefined();
    expect(leaked.callKind).toBe("instance");
  });

  it("resolves parameters, multi-declarator fields, outer class fields, var casts, local methods, generic containers, and this.field", () => {
    const lines = [
      "package com.example;",
      "import com.example.service.ArchiveService;",
      "import com.example.service.OrderService;",
      "import com.example.service.AlphaEngine;",
      "import com.example.model.OrderItem;",
      "import java.util.List;",
      "import java.util.Map;",
      "import java.util.Optional;",
      "public class ImportExecutor {",
      "    private final OrderService primary, secondary;",
      "    private ArchiveService archive;",
      "    private ArchiveService createArchive() { return archive; }",
      "    public void run(",
      "        @NotNull final AlphaEngine engine,",
      "        Optional<ArchiveService> optArchive,",
      "        Map<String, List<OrderItem>> itemsByKey,",
      "        Object raw",
      "    ) {",
      "        AlphaEngine archive = engine;",
      "        archive.boot();",
      "        this.archive.flush();",
      "        secondary.submit();",
      "        var created = new OrderService();",
      "        created.cancel();",
      "        var casted = (ArchiveService) raw;",
      "        casted.verify();",
      "        var fromLocal = createArchive();",
      "        fromLocal.seal();",
      "        var unwrapped = optArchive.get();",
      "        unwrapped.sync();",
      "        var list = itemsByKey.get(\"k\");",
      "        var first = list.get(0);",
      "        first.validate();",
      "    }",
      "    class InnerRunner {",
      "        void go() {",
      "            primary.dispatch();",
      "        }",
      "    }",
      "}",
    ];

    expect(atLine(lines, 19, "boot")).toMatchObject({ typeName: "AlphaEngine", callKind: "instance" });
    // `this.archive` bypasses local shadowing variable and resolves class field `ArchiveService`
    expect(atLine(lines, 20, "flush")).toMatchObject({ typeName: "ArchiveService", callKind: "instance" });
    expect(atLine(lines, 21, "submit")).toMatchObject({ typeName: "OrderService", callKind: "instance" });
    expect(atLine(lines, 23, "cancel")).toMatchObject({ typeName: "OrderService", callKind: "instance" });
    expect(atLine(lines, 25, "verify")).toMatchObject({ typeName: "ArchiveService", callKind: "instance" });
    expect(atLine(lines, 27, "seal")).toMatchObject({ typeName: "ArchiveService", callKind: "instance" });
    expect(atLine(lines, 29, "sync")).toMatchObject({ typeName: "ArchiveService", callKind: "instance" });
    expect(atLine(lines, 32, "validate")).toMatchObject({ typeName: "OrderItem", callKind: "instance" });
    // Outer class field accessed inside nested class
    expect(atLine(lines, 36, "dispatch")).toMatchObject({ typeName: "OrderService", callKind: "instance" });
  });

  it("handles direct call-site casts, constructors, chained expressions, super, and Kotlin declarations", () => {
    const javaLines = [
      "package com.example.flow;",
      "import com.example.service.ArchiveService;",
      "import com.example.service.OrderService;",
      "public class ReviewModule extends BaseModule {",
      "    public void execute(Object raw, Object selector, Object ds) {",
      "        ((ArchiveService) raw).compact(1, 2);",
      "        new OrderService(ds).place(\"ord-1\");",
      "        selector.select(ds).preCheck(raw);",
      "        get(ds).postCheck();",
      "        super.onFinish(raw);",
      "    }",
      "}",
    ];

    expect(atLine(javaLines, 5, "compact")).toMatchObject({
      typeName: "ArchiveService",
      targetPath: "com/example/service/ArchiveService",
      member: "compact",
      arity: 2,
      receiverExpr: "((ArchiveService) raw)",
      callKind: "chained",
    });
    expect(atLine(javaLines, 6, "place")).toMatchObject({
      typeName: "OrderService",
      targetPath: "com/example/service/OrderService",
      member: "place",
      arity: 1,
      receiverExpr: "new OrderService(ds)",
      callKind: "chained",
    });
    const chained1 = atLine(javaLines, 7, "preCheck")!;
    expect(chained1).toMatchObject({
      member: "preCheck",
      arity: 1,
      receiverExpr: "selector.select(ds)",
      callKind: "chained",
      ownerPackage: "com/example/flow",
    });
    expect(chained1.typeName).toBeUndefined();

    const chained2 = atLine(javaLines, 8, "postCheck")!;
    expect(chained2).toMatchObject({
      member: "postCheck",
      arity: 0,
      receiverExpr: "get(ds)",
      callKind: "chained",
      ownerPackage: "com/example/flow",
    });

    const superCall = atLine(javaLines, 9, "onFinish")!;
    expect(superCall).toMatchObject({
      member: "onFinish",
      ownerType: "ReviewModule",
      ownerPackage: "com/example/flow",
      arity: 1,
      callKind: "super",
    });
    expect(superCall.sameFileLine).toBeUndefined();

    // Kotlin support
    const ktSource = "app/src/main/kotlin/com/example/Runner.kt";
    const ktLines = [
      "package com.example",
      "import com.example.service.ArchiveService",
      "import com.example.service.AlphaEngine",
      "class Runner(private val engine: AlphaEngine) {",
      "    fun start(svc: ArchiveService?) {",
      "        val local: ArchiveService = svc!!",
      "        local.flush()",
      "        engine.boot()",
      "        svc.close()",
      "    }",
      "}",
    ];
    expect(atLine(ktLines, 6, "flush", ktSource)).toMatchObject({ typeName: "ArchiveService", arity: 0 });
    expect(atLine(ktLines, 7, "boot", ktSource)).toMatchObject({ typeName: "AlphaEngine", arity: 0 });
    expect(atLine(ktLines, 8, "close", ktSource)).toMatchObject({ typeName: "ArchiveService", arity: 0 });
  });
});

describe("Java arity counting & overload resolution", () => {
  it("counts call arguments accurately across strings, generics, comparisons, lambdas, and arrays", () => {
    const check = (call: string, expected: number | undefined) => {
      expect(countJavaCallArgs(call, call.indexOf("(")), call).toBe(expected);
    };
    check("run()", 0);
    check("run(   )", 0);
    check("run(/* empty */)", 0);
    check('run("hello")', 1);
    check('run("a, b", "c, d")', 2);
    check("run(a < b, c > d)", 2);
    check("run(new HashMap<String, List<Integer>>(), x)", 2);
    check("run(Collections.<String, Integer>emptyMap(), x, y)", 3);
    check("run(x -> compute(x, 1), new int[]{1, 2, 3})", 2);
    check("run(a,\n  b,\n  c)", 3);
    check("run(unclosed", undefined);
  });

  it("counts declared parameters including annotations, generics, and varargs", () => {
    const check = (sig: string, expected: { min: number; max: number } | undefined) => {
      expect(countJavaDeclParams(sig, sig.indexOf("(")), sig).toEqual(expected);
    };
    check("void run()", { min: 0, max: 0 });
    check('void run(@Param("a, b") Map<String, List<Integer>> m, int count)', { min: 2, max: 2 });
    check('void run(@Param("...") String label)', { min: 1, max: 1 });
    check("void run(String fmt, Object... args)", { min: 1, max: Infinity });
    check("void run(String... args)", { min: 0, max: Infinity });
    check("fun run(a: Int, vararg rest: String)", { min: 1, max: Infinity });
  });

  it("keeps calls scoped to the owner when only another class or overload matches locally", () => {
    const lines = [
      "class Import { void preCheck() {} }",
      "class Archive extends Base {",
      "  void check(int task) {}",
      "  void run() {",
      "    this.preCheck();",
      "    check();",
      "  }",
      "}",
    ];
    for (const i of [4, 5]) {
      const ref = referenceAt(lines[i], lines[i].indexOf("(") - 1, "Archive.java", lines, i);
      expect(ref).toMatchObject({ ownerType: "Archive", arity: 0 });
      expect(ref?.sameFileLine).toBeUndefined();
    }
    expect(javaMethodLineInType(lines.join("\n"), "Archive", "check", 0)).toBeUndefined();
  });

  it("resolves overloaded methods by arity (exact -> varargs -> fallback) and detects missing inherited methods", () => {
    const text = [
      "package com.example;",
      "public class ImportExecutor extends BaseExecutor {",
      "    public void execute(String id) {}",
      "    public void execute(String id, boolean dryRun) {}",
      "    public void execute(String id, Object... extras) {}",
      "    public void runAll() {",
      '        execute("a", true);',
      '        execute("a", 1, 2, 3);',
      '        execute("a");',
      "    }",
      "}",
    ].join("\n");

    expect(javaDeclarationLine(text, "ImportExecutor", "execute", 1)).toBe(3);
    expect(javaDeclarationLine(text, "ImportExecutor", "execute", 2)).toBe(4);
    expect(javaDeclarationLine(text, "ImportExecutor", "execute", 4)).toBe(5);
    expect(javaDeclarationLine(text, "ImportExecutor", "execute", 0)).toBe(3);
    expect(javaMethodDeclarationLine(text, "execute", "ImportExecutor", 2)).toBe(4);
    expect(declarationLineForLanguage(text, "java", "execute", "ImportExecutor", 2)).toBe(4);
    expect(javaMethodLineInType(text, "ImportExecutor", "execute", 2)).toBe(4);
    // Inherited method not declared on ImportExecutor -> javaMethodLineInType returns undefined, javaDeclarationLine falls back to class line 2
    expect(javaMethodLineInType(text, "ImportExecutor", "inheritedReset", 0)).toBeUndefined();
    expect(javaDeclarationLine(text, "ImportExecutor", "inheritedReset", 0)).toBe(2);

    // Same-file calls jump to exact overload lines and carry arity/ownerPackage
    const lines = text.split("\n");
    const src = "app/src/main/java/com/example/ImportExecutor.java";
    const call2 = referenceAt(lines[6], lines[6].indexOf("execute") + 1, src, lines, 6)!;
    expect(call2).toMatchObject({ sameFileLine: 4, arity: 2, callKind: "unqualified", ownerPackage: "com/example" });
    const callVarargs = referenceAt(lines[7], lines[7].indexOf("execute") + 1, src, lines, 7)!;
    expect(callVarargs).toMatchObject({ sameFileLine: 5, arity: 4, callKind: "unqualified" });
    const call1 = referenceAt(lines[8], lines[8].indexOf("execute") + 1, src, lines, 8)!;
    expect(call1).toMatchObject({ sameFileLine: 3, arity: 1, callKind: "unqualified" });

    // Declaration arity: fixed arity populated; varargs omits arity
    const decl2 = referenceAt(lines[3], lines[3].indexOf("execute") + 1, src, lines, 3)!;
    expect(decl2).toMatchObject({ methodKind: "declaration", arity: 2, ownerPackage: "com/example" });
    const declVarargs = referenceAt(lines[4], lines[4].indexOf("execute") + 1, src, lines, 4)!;
    expect(declVarargs.methodKind).toBe("declaration");
    expect(declVarargs.arity).toBeUndefined();
  });
});

describe("SymbolMatchesPicker ownerType and confidence rendering", () => {
  it("renders distinct ownerType next to filename and dims possible-confidence matches", () => {
    const html = renderToStaticMarkup(
      createElement(SymbolMatchesPicker, {
        symbol: "execute",
        mode: "declarations",
        matches: [
          {
            path: "app/src/main/java/com/example/ImportExecutor.java",
            name: "ImportExecutor.java",
            line: 12,
            lineText: "public void execute() {}",
            matchStart: 12,
            matchEnd: 19,
            isDeclaration: true,
            ownerType: "ImportExecutor",
            confidence: "exact",
          },
          {
            path: "app/src/main/java/com/example/ArchiveService.java",
            name: "ArchiveService.java",
            line: 44,
            lineText: "public void execute() {}",
            matchStart: 12,
            matchEnd: 19,
            isDeclaration: true,
            ownerType: "NestedRunner",
            confidence: "possible",
          },
        ],
        onChoose: () => {},
        onClose: () => {},
      }),
    );

    // Identical ownerType ("ImportExecutor") is not duplicated; distinct nested ownerType ("NestedRunner") is shown
    expect(html).toContain("NestedRunner");
    expect(html.match(/ImportExecutor/g)).toHaveLength(2); // row filename + active path footer only
    expect(html.match(/opacity-75/g)).toHaveLength(1);
    // Compact 2-match dialog omits the filter input bar
    expect(html).not.toContain('aria-label="过滤符号匹配结果"');
  });

  it("renders a quick-filter input for 4+ symbol matches and filters by filename, ownerType, snippet, or line", () => {
    const matches = [
      {
        path: "src/service/OrderService.java",
        name: "OrderService.java",
        line: 24,
        lineText: "order.process(ctx);",
        matchStart: 6,
        matchEnd: 13,
        isDeclaration: false,
        ownerType: "OrderService",
      },
      {
        path: "src/service/BillingService.java",
        name: "BillingService.java",
        line: 88,
        lineText: "billing.process(invoice);",
        matchStart: 8,
        matchEnd: 15,
        isDeclaration: false,
        ownerType: "BillingService",
      },
      {
        path: "src/worker/RetryWorker.java",
        name: "RetryWorker.java",
        line: 102,
        lineText: "runner.process(job);",
        matchStart: 7,
        matchEnd: 14,
        isDeclaration: false,
        ownerType: "RetryWorker",
      },
      {
        path: "src/test/OrderServiceTest.java",
        name: "OrderServiceTest.java",
        line: 15,
        lineText: "svc.process(mockReq);",
        matchStart: 4,
        matchEnd: 11,
        isDeclaration: false,
        ownerType: "OrderServiceTest",
      },
    ];

    const html = renderToStaticMarkup(
      createElement(SymbolMatchesPicker, {
        symbol: "process",
        mode: "usages",
        matches,
        onChoose: () => {},
        onClose: () => {},
      }),
    );
    expect(html).toContain('aria-label="过滤符号匹配结果"');

    expect(filterSymbolMatches(matches, "billing").map((m) => m.name)).toEqual(["BillingService.java"]);
    expect(filterSymbolMatches(matches, "order :15").map((m) => m.name)).toEqual(["OrderServiceTest.java"]);
    expect(filterSymbolMatches(matches, "mockReq").map((m) => m.line)).toEqual([15]);
    expect(filterSymbolMatches(matches, "nonexistent")).toEqual([]);
  });
});

describe("mock bridge writeWorkspaceFile", () => {
  it("finds mock Java constant usages and isolates edits between workspaces", async () => {
    const mock = createMockBridge("default");
    const lookup = (cwd: string) => mock.searchWorkspaceSymbol!(cwd, "MAX_SIZE", "usages", {
      ownerType: "Limits", callKind: "constant",
    });
    const hits = await lookup("project-a");
    expect(hits).toMatchObject([{ path: "src/example/Batch.java", line: 4 }]);
    await mock.writeWorkspaceFile!("project-a", hits[0].path, "class Batch {}");
    expect(await lookup("project-a")).toEqual([]);
    expect(await lookup("project-b")).toEqual(hits);
  });

  it("persists content in memory, bumps stamps, and rejects stale expectedStamp conflicts", async () => {
    const mock = createMockBridge("default");
    const initial = await mock.readWorkspaceFile("/path/to/workspace", "README.md");
    expect(initial.stamp).toBe("mock:README.md");

    const written = await mock.writeWorkspaceFile!(
      "/path/to/workspace",
      "README.md",
      "# Updated\n",
      initial.stamp,
    );
    expect(written).toMatchObject({ path: "README.md", size: 10, stamp: "mock:README.md:v1" });

    const reloaded = await mock.readWorkspaceFile("/path/to/workspace", "README.md");
    expect(reloaded.content).toBe("# Updated\n");
    expect(reloaded.stamp).toBe("mock:README.md:v1");
    expect(await mock.workspaceFileStamps!("/path/to/workspace", ["README.md"])).toEqual(["mock:README.md:v1"]);

    await expect(
      mock.writeWorkspaceFile!("/path/to/workspace", "README.md", "# Stale\n", initial.stamp),
    ).rejects.toMatchObject({ code: "file_conflict" });
  });
});
