import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { WorkspaceContentSearchResult } from "../bridge/types";
import {
  buildMatchKey,
  flattenVisibleMatches,
  isMultiRepoSearchResult,
  isNonMatchButtonTarget,
  isStaleSearchSeq,
  splitFilePath,
  splitMatchPreview,
  stepVisibleMatchIndex,
  WorkspaceSearchPane,
} from "./WorkspaceSearchPane";

function singleRepoFixture(truncated = false): WorkspaceContentSearchResult {
  return {
    query: "目标",
    totalMatches: 2,
    totalFiles: 1,
    truncated,
    groups: [
      {
        repoRelPath: ".",
        repoName: "workspace",
        matchCount: 2,
        files: [
          {
            path: "src/app.ts",
            repoPath: "src/app.ts",
            matchCount: 2,
            matches: [
              {
                line: 12,
                column: 7,
                length: 2,
                lineText: "const 目标 = 1;",
                matchStart: 6,
                matchEnd: 8,
              },
              {
                line: 20,
                column: 10,
                length: 2,
                lineText: "return 目标 + 1;",
                matchStart: 7,
                matchEnd: 9,
              },
            ],
          },
        ],
      },
    ],
  };
}

function multiRepoFixture(): WorkspaceContentSearchResult {
  return {
    query: "TOKEN",
    totalMatches: 3,
    totalFiles: 3,
    truncated: false,
    groups: [
      {
        repoRelPath: ".",
        repoName: "workspace",
        matchCount: 1,
        files: [
          {
            path: "README.md",
            repoPath: "README.md",
            matchCount: 1,
            matches: [
              {
                line: 1,
                column: 1,
                length: 5,
                lineText: "TOKEN overview",
                matchStart: 0,
                matchEnd: 5,
              },
            ],
          },
        ],
      },
      {
        repoRelPath: "services/order",
        repoName: "order",
        matchCount: 1,
        files: [
          {
            path: "services/order/src/api.ts",
            repoPath: "src/api.ts",
            matchCount: 1,
            matches: [
              {
                line: 8,
                column: 13,
                length: 5,
                lineText: "export const TOKEN = 'o';",
                matchStart: 13,
                matchEnd: 18,
              },
            ],
          },
        ],
      },
      {
        repoRelPath: "services/user",
        repoName: "user",
        matchCount: 1,
        files: [
          {
            path: "services/user/src/auth.ts",
            repoPath: "src/auth.ts",
            matchCount: 1,
            matches: [
              {
                line: 4,
                column: 13,
                length: 5,
                lineText: "export const TOKEN = 'u';",
                matchStart: 13,
                matchEnd: 18,
              },
            ],
          },
        ],
      },
    ],
  };
}

describe("WorkspaceSearchPane helpers", () => {
  it("slices ASCII, CJK, and emoji UTF-16 offsets accurately and clamps out-of-bounds", () => {
    expect(splitMatchPreview("hello world", 0, 5)).toEqual({
      before: "",
      match: "hello",
      after: " world",
    });
    expect(splitMatchPreview("hello world", 6, 11)).toEqual({
      before: "hello ",
      match: "world",
      after: "",
    });
    // Emoji occupies 2 UTF-16 code units.
    const line = "前缀😀搜索目标后缀";
    const start = "前缀😀".length;
    const end = start + "搜索目标".length;
    expect(splitMatchPreview(line, start, end)).toEqual({
      before: "前缀😀",
      match: "搜索目标",
      after: "后缀",
    });
    // Clamps negative, inverted, and overflowing bounds cleanly.
    expect(splitMatchPreview("abc", -5, 99)).toEqual({
      before: "",
      match: "abc",
      after: "",
    });
    expect(splitMatchPreview("abc", 3, 1)).toEqual({
      before: "abc",
      match: "",
      after: "",
    });
  });

  it("splits file paths and identifies multi-repo results", () => {
    expect(splitFilePath("README.md")).toEqual({ fileName: "README.md", dirPath: "" });
    expect(splitFilePath("services/order/src/api.ts")).toEqual({
      fileName: "api.ts",
      dirPath: "services/order/src",
    });
    expect(isMultiRepoSearchResult(singleRepoFixture())).toBe(false);
    expect(isMultiRepoSearchResult(multiRepoFixture())).toBe(true);
    expect(isStaleSearchSeq(2, 3)).toBe(true);
    expect(isStaleSearchSeq(3, 3)).toBe(false);
  });

  it("flattens visible matches respecting collapsed repos and files and steps cleanly", () => {
    const multi = multiRepoFixture();
    const all = flattenVisibleMatches(multi, new Set(), new Set());
    expect(all.map((m) => m.filePath)).toEqual([
      "README.md",
      "services/order/src/api.ts",
      "services/user/src/auth.ts",
    ]);

    const repoCollapsed = flattenVisibleMatches(multi, new Set(["services/order"]), new Set());
    expect(repoCollapsed.map((m) => m.filePath)).toEqual([
      "README.md",
      "services/user/src/auth.ts",
    ]);

    const fileCollapsed = flattenVisibleMatches(
      multi,
      new Set(),
      new Set(["services/user\0services/user/src/auth.ts"]),
    );
    expect(fileCollapsed.map((m) => m.filePath)).toEqual([
      "README.md",
      "services/order/src/api.ts",
    ]);

    // Single-repo mode ignores repo collapse so files remain visible.
    const single = singleRepoFixture();
    const singleVisible = flattenVisibleMatches(single, new Set(["."]), new Set());
    expect(singleVisible).toHaveLength(2);
    expect(singleVisible[0].key).toBe(buildMatchKey(".", "src/app.ts", 12, 7, 0));

    expect(stepVisibleMatchIndex(-1, 3, 1)).toBe(0);
    expect(stepVisibleMatchIndex(-1, 3, -1)).toBe(2);
    expect(stepVisibleMatchIndex(2, 3, 1)).toBe(0);
    expect(stepVisibleMatchIndex(0, 3, -1)).toBe(2);
    expect(stepVisibleMatchIndex(0, 0, 1)).toBe(-1);

    expect(
      isNonMatchButtonTarget({ tagName: "BUTTON", hasAttribute: () => false }),
    ).toBe(true);
    expect(
      isNonMatchButtonTarget({
        tagName: "button",
        hasAttribute: (name) => name === "data-search-match",
      }),
    ).toBe(false);
    expect(
      isNonMatchButtonTarget({ tagName: "INPUT", hasAttribute: () => false }),
    ).toBe(false);
  });
});

describe("WorkspaceSearchPane rendering", () => {
  it("renders single-repo matches directly without a redundant repo header and shows truncation banner", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceSearchPane, {
        tabId: "t1",
        cwd: "/path/to/workspace",
        initialQuery: "目标",
        initialResult: singleRepoFixture(true),
        onOpenMatch: () => undefined,
      }),
    );
    expect(html).toContain("app.ts");
    expect(html).toContain("src");
    expect(html).toContain("<mark");
    expect(html).toContain("目标");
    expect(html).toContain("data-search-truncated");
    expect(html).not.toContain("data-search-repo-header");
    expect(html).toContain("2");
  });

  it("renders multi-repo groups with repo names and match counts", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceSearchPane, {
        tabId: "t1",
        cwd: "/path/to/workspace",
        initialQuery: "TOKEN",
        initialResult: multiRepoFixture(),
        onOpenMatch: () => undefined,
      }),
    );
    expect(html).toContain("data-search-repo-header");
    expect(html).toContain('data-search-repo="services/order"');
    expect(html).toContain('data-search-repo="services/user"');
    expect(html).toContain("order");
    expect(html).toContain("user");
    expect(html).toContain("README.md");
    expect(html).toContain("auth.ts");
    expect(html).toContain("api.ts");
  });

  it("renders inline invalid-regex error alert without retry button", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceSearchPane, {
        tabId: "t1",
        cwd: "/path/to/workspace",
        initialQuery: "(unclosed",
        initialRegex: true,
        initialError: { code: "invalid_regex", message: "无效的正则表达式：unclosed group" },
        onOpenMatch: () => undefined,
      }),
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("无效的正则表达式：unclosed group");
    expect(html).not.toContain("重试");
  });
});
