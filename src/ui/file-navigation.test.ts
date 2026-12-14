import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { WorkspaceFileEntry } from "../bridge/types";
import {
  clearJavaLookups,
  findMatches,
  javaDeclarationLine,
  javaMethodDeclarationLine,
  lookupJavaFiles,
  matchingFiles,
  normalizeRelativePath,
  referenceAt,
} from "./file-navigation";
import { SymbolMatchesPicker } from "./SymbolMatchesPicker";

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
    expect(at('import React from "react";', "react", "a.ts")).toBeNull();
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
