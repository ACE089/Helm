import { describe, expect, it } from "vitest";
import { createMockBridge } from "../bridge/mock";
import type { Bridge, WorkspaceFileEntry } from "../bridge/types";
import type { Item } from "../chat/types";
import {
  JAR_FILE_PREFIX,
  JDK_FILE_PREFIX,
  displayVirtualFilePath,
  extractSessionFilePaths,
  isJarFilePath,
  isJdkFilePath,
  isVirtualDependencyPath,
  parseFileReference,
  parseJarFilePath,
  pickBestWorkspaceMatch,
  rankWorkspaceMatches,
  resolveWorkspaceFileCandidates,
  resolveWorkspaceFileRef,
  splitPlainTextFileRefs,
} from "./file-path-resolver";
import { buildFileTabLabels } from "./file-blame";

describe("parseFileReference", () => {
  it("extracts explicit paths with Unicode filenames from chat text", () => {
    const text = "截图：/tmp/预览/截图.png。日志：~/Downloads/构建.log:12";
    expect(splitPlainTextFileRefs(text)).toEqual([
      { kind: "text", text: "截图：" },
      { kind: "file", text: "/tmp/预览/截图.png", ref: { rawPath: "/tmp/预览/截图.png" } },
      { kind: "text", text: "。日志：" },
      { kind: "file", text: "~/Downloads/构建.log:12", ref: { rawPath: "~/Downloads/构建.log", line: 12 } },
    ]);
  });

  it("parses relative, absolute, file://, and line/range suffixes across LLM formats", () => {
    expect(parseFileReference("src/ui/FilesPane.tsx")).toEqual({
      rawPath: "src/ui/FilesPane.tsx",
      line: undefined,
      endLine: undefined,
    });
    expect(parseFileReference("./src/App.tsx:42")).toEqual({
      rawPath: "./src/App.tsx",
      line: 42,
      endLine: undefined,
    });
    expect(parseFileReference("src/App.tsx:42:10")).toEqual({
      rawPath: "src/App.tsx",
      line: 42,
      endLine: undefined,
    });
    expect(parseFileReference("src/App.tsx:10-25")).toEqual({
      rawPath: "src/App.tsx",
      line: 10,
      endLine: 25,
    });
    expect(parseFileReference("file:///Users/demo/project/src/Main.java#L12-L30")).toEqual({
      rawPath: "/Users/demo/project/src/Main.java",
      line: 12,
      endLine: 30,
    });
    expect(parseFileReference("src/Main.java (line 18)")).toEqual({
      rawPath: "src/Main.java",
      line: 18,
      endLine: undefined,
    });
    expect(parseFileReference("SampleCollector.java:23", { allowBareFilename: true })).toEqual({
      rawPath: "SampleCollector.java",
      line: 23,
      endLine: undefined,
    });
  });

  it("rejects URLs, version numbers, dates, and non-file expressions", () => {
    expect(parseFileReference("https://example.com/src/App.tsx")).toBeNull();
    expect(parseFileReference("http://127.0.0.1:1420/foo.ts")).toBeNull();
    expect(parseFileReference("v1.5.26", { allowBareFilename: true })).toBeNull();
    expect(parseFileReference("2026/12/08")).toBeNull();
    expect(parseFileReference("改动/Review")).toBeNull();
    expect(parseFileReference("console.log", { allowBareFilename: true })).toBeNull();
    expect(parseFileReference("a.go", { allowBareFilename: true })).toBeNull();
  });
});

describe("splitPlainTextFileRefs", () => {
  it("extracts unquoted file paths from mixed prose while ignoring web URLs", () => {
    const segments = splitPlainTextFileRefs(
      "请检查 src/App.tsx:12 和 https://github.com/org/repo/src/App.tsx 以及 ./package.json。",
    );
    const fileParts = segments.filter((s) => s.kind === "file");
    expect(fileParts.map((f) => f.text)).toEqual(["src/App.tsx:12", "./package.json"]);
  });
});

describe("resolveWorkspaceFileRef", () => {
  const mock = createMockBridge("default");
  const cwd = "/Users/demo/workspace";

  it("resolves exact relative, absolute, prefixed, partial, and bare filename references", async () => {
    // Direct relative
    expect(await resolveWorkspaceFileRef(mock, cwd, "src/App.tsx:5")).toEqual({
      relPath: "src/App.tsx",
      line: 5,
      endLine: undefined,
    });

    // Absolute inside cwd
    expect(
      await resolveWorkspaceFileRef(mock, cwd, "/Users/demo/workspace/src/main.tsx#L8-L10"),
    ).toEqual({
      relPath: "src/main.tsx",
      line: 8,
      endLine: 10,
    });

    // Redundant workspace basename prefix
    expect(await resolveWorkspaceFileRef(mock, cwd, "workspace/src/App.tsx")).toEqual({
      relPath: "src/App.tsx",
      line: undefined,
      endLine: undefined,
    });

    // Partial sub-repo suffix
    expect(await resolveWorkspaceFileRef(mock, cwd, "order/validator.ts:6")).toEqual({
      relPath: "order-core/order-service/src/order/validator.ts",
      line: 6,
      endLine: undefined,
    });

    // Bare filename resolved via workspace search
    expect(await resolveWorkspaceFileRef(mock, cwd, "placement.ts")).toEqual({
      relPath: "order-core/order-service/src/order/placement.ts",
      line: undefined,
      endLine: undefined,
    });

    // Missing file returns null
    expect(await resolveWorkspaceFileRef(mock, cwd, "nonexistent/file.ts")).toBeNull();
  });

  it("prefers longest matching path suffix when multiple files share a name", () => {
    const best = pickBestWorkspaceMatch("order/types.ts", [
      { name: "types.ts", path: "src/bridge/types.ts", isDir: false, size: 100, isHidden: false },
      {
        name: "types.ts",
        path: "order-core/order-service/src/order/types.ts",
        isDir: false,
        size: 100,
        isHidden: false,
      },
    ]);
    expect(best).toBe("order-core/order-service/src/order/types.ts");
  });
});

function fileEntry(path: string, isDir = false): WorkspaceFileEntry {
  const name = path.split("/").pop() ?? path;
  return { name, path, isDir, size: isDir ? 0 : 120, isHidden: name.startsWith(".") };
}

describe("rankWorkspaceMatches", () => {
  it("ranks session-touched files above shallower untouched duplicates and preserves session recency", () => {
    const entries: WorkspaceFileEntry[] = [
      fileEntry("Config.ts"),
      fileEntry("services/auth/src/Config.ts"),
      fileEntry("services/billing/src/Config.ts"),
      fileEntry("services/orders/src/Config.ts"),
      fileEntry("services/orders/src/MyConfig.ts"),
      fileEntry("services/Config.ts", true), // directory should be excluded
    ];

    const ranked = rankWorkspaceMatches("Config.ts", entries, {
      cwd: "/Users/demo/workspace",
      sessionPaths: [
        "/Users/demo/workspace/services/billing/src/Config.ts",
        "services/orders/src/Config.ts",
      ],
    });

    expect(ranked.map((c) => ({ relPath: c.relPath, inSession: c.inSession, dirPath: c.dirPath }))).toEqual([
      { relPath: "services/billing/src/Config.ts", inSession: true, dirPath: "services/billing/src" },
      { relPath: "services/orders/src/Config.ts", inSession: true, dirPath: "services/orders/src" },
      { relPath: "Config.ts", inSession: false, dirPath: "" },
      { relPath: "services/auth/src/Config.ts", inSession: false, dirPath: "services/auth/src" },
    ]);
  });

  it("narrows multi-segment partial paths to the highest matching suffix tier", () => {
    const entries: WorkspaceFileEntry[] = [
      fileEntry("src/bridge/types.ts"),
      fileEntry("order-core/order-service/src/order/types.ts"),
    ];

    const narrowed = rankWorkspaceMatches("order/types.ts", entries);
    expect(narrowed.map((c) => c.relPath)).toEqual([
      "order-core/order-service/src/order/types.ts",
    ]);

    const multiTieEntries: WorkspaceFileEntry[] = [
      fileEntry("svc-a/src/Config.ts"),
      fileEntry("svc-b/src/Config.ts"),
      fileEntry("other/Config.ts"),
    ];
    const tied = rankWorkspaceMatches("src/Config.ts", multiTieEntries, {
      sessionPaths: ["svc-b/src/Config.ts"],
    });
    expect(tied.map((c) => c.relPath)).toEqual([
      "svc-b/src/Config.ts",
      "svc-a/src/Config.ts",
    ]);
  });
});

describe("extractSessionFilePaths", () => {
  it("extracts paths from tools, user mentions/attachments, extraPaths, and prose in priority order", () => {
    const cwd = "/Users/demo/workspace";
    const items: Item[] = [
      {
        kind: "user",
        id: "u1",
        text: "请对比 docs/design/spec.md 和下面附件",
        images: [],
        attachments: [
          {
            id: "a1",
            index: 1,
            kind: "file",
            name: "old.ts",
            path: "/Users/demo/workspace/pkg-a/Config.ts",
          },
        ],
        segments: [
          {
            type: "mention",
            attachmentId: "a2",
            kind: "file",
            label: "mention.ts",
            path: "pkg-b/Config.ts",
          },
        ],
      },
      {
        kind: "assistant",
        id: "a1",
        messageId: "m1",
        streamed: false,
        blocks: [
          {
            kind: "tool",
            id: "t1",
            name: "Read",
            input: { file_path: "/Users/demo/workspace/pkg-c/Config.ts" },
            inputJson: "",
            status: "done",
            childCount: 0,
          },
          {
            kind: "tool",
            id: "t2",
            name: "Edit",
            input: { file_path: "/Users/demo/workspace/pkg-d/Config.ts" },
            inputJson: "",
            status: "done",
            childCount: 0,
          },
          {
            kind: "text",
            text: "已更新 pkg-e/types.ts:12。",
          },
        ],
      },
    ];

    const paths = extractSessionFilePaths(items, cwd, ["pkg-extra/Config.ts"]);
    // Most recent tool call first, then earlier tool call, then user attachment/mention, then extraPaths, then prose mentions
    expect(paths).toEqual([
      "pkg-d/Config.ts",
      "pkg-c/Config.ts",
      "pkg-a/Config.ts",
      "pkg-b/Config.ts",
      "pkg-extra/Config.ts",
      "pkg-e/types.ts",
      "docs/design/spec.md",
    ]);
  });
});

describe("resolveWorkspaceFileCandidates", () => {
  const mock = createMockBridge("default");
  const cwd = "/Users/demo/workspace";

  it("returns a single exact candidate for explicit relative/absolute paths and unique bare filenames", async () => {
    const explicit = await resolveWorkspaceFileCandidates(mock, cwd, "./package.json:3");
    expect(explicit.line).toBe(3);
    expect(explicit.candidates).toHaveLength(1);
    expect(explicit.candidates[0]).toMatchObject({
      relPath: "package.json",
      exactMatch: true,
    });

    const uniqueBare = await resolveWorkspaceFileCandidates(mock, cwd, "placement.ts:10-15");
    expect(uniqueBare.line).toBe(10);
    expect(uniqueBare.endLine).toBe(15);
    expect(uniqueBare.candidates).toHaveLength(1);
    expect(uniqueBare.candidates[0].relPath).toBe("order-core/order-service/src/order/placement.ts");
  });

  it("returns all ranked candidates for duplicate bare filenames and promotes session files first", async () => {
    // Mock workspace has both `package.json` and `order-core/package.json`
    const noSession = await resolveWorkspaceFileCandidates(mock, cwd, "package.json");
    expect(noSession.candidates.map((c) => c.relPath)).toEqual([
      "package.json",
      "order-core/package.json",
    ]);

    const withSession = await resolveWorkspaceFileCandidates(mock, cwd, "package.json", {
      sessionPaths: ["/Users/demo/workspace/order-core/package.json"],
    });
    expect(withSession.candidates.map((c) => ({ relPath: c.relPath, inSession: c.inSession }))).toEqual([
      { relPath: "order-core/package.json", inSession: true },
      { relPath: "package.json", inSession: false },
    ]);
  });

  it("handles multiple duplicate candidates with custom workspace API and line numbers", async () => {
    const customApi: Pick<Bridge, "readWorkspaceFile" | "searchWorkspaceFiles"> = {
      readWorkspaceFile: async () => {
        throw new Error("not at root");
      },
      searchWorkspaceFiles: async () => [
        fileEntry("module-a/src/Config.java"),
        fileEntry("module-b/src/Config.java"),
        fileEntry("module-c/src/Config.java"),
      ],
    };

    const res = await resolveWorkspaceFileCandidates(customApi, cwd, "Config.java:42-50", {
      sessionPaths: ["module-b/src/Config.java"],
    });
    expect(res.line).toBe(42);
    expect(res.endLine).toBe(50);
    expect(res.candidates.map((c) => ({ relPath: c.relPath, inSession: c.inSession }))).toEqual([
      { relPath: "module-b/src/Config.java", inSession: true },
      { relPath: "module-a/src/Config.java", inSession: false },
      { relPath: "module-c/src/Config.java", inSession: false },
    ]);
  });

  it("returns empty candidates when no matching file exists", async () => {
    const missing = await resolveWorkspaceFileCandidates(mock, cwd, "DoesNotExist.java");
    expect(missing.candidates).toEqual([]);
  });

  it("resolves safe external files outside the workspace and surfaces policy blocks", async () => {
    const shot = await resolveWorkspaceFileCandidates(mock, cwd, "/tmp/screenshot.png");
    expect(shot.candidates).toHaveLength(1);
    expect(shot.candidates[0]).toMatchObject({
      relPath: "external:/tmp/screenshot.png",
      fileName: "screenshot.png",
      exactMatch: true,
    });
    expect(shot.candidates[0].preloaded?.isImage).toBe(true);

    const privateTmp = await resolveWorkspaceFileRef(mock, cwd, "/private/tmp/screenshot.png");
    expect(privateTmp?.relPath).toBe("external:/tmp/screenshot.png");
    expect(privateTmp?.preloaded?.isImage).toBe(true);

    const systemFile = await resolveWorkspaceFileCandidates(mock, cwd, "/etc/hosts");
    expect(systemFile.candidates[0]?.relPath).toBe("external:/etc/hosts");

    const screenshot = "~/.gemini/antigravity-cli/brain/example/verify/preview.png";
    const agent = await resolveWorkspaceFileCandidates(mock, cwd, screenshot);
    expect(agent.candidates[0]).toMatchObject({
      relPath: `external:${screenshot}`,
      preloaded: { isImage: true, mediaType: "image/png" },
    });

    const blocked = await resolveWorkspaceFileCandidates(mock, cwd, "~/.gemini/oauth_creds.json");
    expect(blocked.candidates).toEqual([]);
    expect(blocked.blockedReason).toContain("敏感路径");

    const blockedSsh = await resolveWorkspaceFileRef(mock, cwd, "~/.ssh/id_rsa");
    expect(blockedSsh?.relPath).toBe("");
    expect(blockedSsh?.blockedReason).toContain("敏感路径");
  });

  it("reports an unavailable local file without searching for a workspace namesake", async () => {
    const api = {
      readWorkspaceFile: mock.readWorkspaceFile,
      searchWorkspaceFiles: async () => { throw new Error("unexpected workspace search"); },
    };
    const missing = await resolveWorkspaceFileRef(api, cwd, "/tmp/App.tsx");
    expect(missing?.relPath).toBe("");
    expect(missing?.blockedReason).toContain("/tmp/App.tsx");

    const result = await resolveWorkspaceFileCandidates(api, cwd, "external:/tmp/screenshot.png");
    expect(result.candidates[0]?.relPath).toBe("external:/tmp/screenshot.png");
  });
});

describe("virtual dependency path helpers", () => {
  it("exports expected prefixes and identifies jar and jdk virtual paths", () => {
    expect(JAR_FILE_PREFIX).toBe("jar:");
    expect(JDK_FILE_PREFIX).toBe("jdk:/");

    const jarPath = "jar:/path/to/demo-lib-1.0.0.jar!com/example/dep/WidgetParam.java";
    const jdkPath = "jdk:/java/util/List.java";

    expect(isJarFilePath(jarPath)).toBe(true);
    expect(isJarFilePath("jar:/path/to/demo-lib-1.0.0.jar")).toBe(false);
    expect(isJarFilePath(jdkPath)).toBe(false);
    expect(isJarFilePath("src/App.tsx")).toBe(false);

    expect(isJdkFilePath(jdkPath)).toBe(true);
    expect(isJdkFilePath("jdk:java/util/List.java")).toBe(false);
    expect(isJdkFilePath(jarPath)).toBe(false);

    expect(isVirtualDependencyPath(jarPath)).toBe(true);
    expect(isVirtualDependencyPath(jdkPath)).toBe(true);
    expect(isVirtualDependencyPath("external:/tmp/screenshot.png")).toBe(false);
    expect(isVirtualDependencyPath("src/App.tsx")).toBe(false);
  });

  it("parses jar paths using the last bang separator and normalizes slashes", () => {
    expect(
      parseJarFilePath("jar:/path/to/demo-lib-1.0.0.jar!com/example/dep/WidgetParam.java"),
    ).toEqual({
      jarPath: "/path/to/demo-lib-1.0.0.jar",
      jarName: "demo-lib-1.0.0.jar",
      entryPath: "com/example/dep/WidgetParam.java",
    });

    // Leading slash after `!` and nested `!` in path
    expect(
      parseJarFilePath("jar:/path/to/dir!v1/demo-lib-1.0.0.jar!/com/example/dep/WidgetParam.class"),
    ).toEqual({
      jarPath: "/path/to/dir!v1/demo-lib-1.0.0.jar",
      jarName: "demo-lib-1.0.0.jar",
      entryPath: "com/example/dep/WidgetParam.class",
    });

    // Backslashes normalized
    expect(
      parseJarFilePath("jar:C:\\repo\\demo-lib-1.0.0.jar!\\com\\example\\dep\\WidgetParam.java"),
    ).toEqual({
      jarPath: "C:/repo/demo-lib-1.0.0.jar",
      jarName: "demo-lib-1.0.0.jar",
      entryPath: "com/example/dep/WidgetParam.java",
    });

    // Malformed / empty parts return null
    expect(parseJarFilePath("jar:/path/to/demo-lib-1.0.0.jar")).toBeNull();
    expect(parseJarFilePath("jar:!com/example/dep/WidgetParam.java")).toBeNull();
    expect(parseJarFilePath("jar:/path/to/demo-lib-1.0.0.jar!")).toBeNull();
    expect(parseJarFilePath("jar:/path/to/demo-lib-1.0.0.jar!///")).toBeNull();
    expect(parseJarFilePath("jar:/path/to/dir/!com/example/dep/WidgetParam.java")).toBeNull();
    expect(parseJarFilePath("src/App.tsx")).toBeNull();
  });

  it("formats display paths for jar, jdk, external, and normal paths", () => {
    expect(
      displayVirtualFilePath("jar:/path/to/demo-lib-1.0.0.jar!com/example/dep/WidgetParam.class"),
    ).toBe("com/example/dep/WidgetParam.class");
    expect(displayVirtualFilePath("jdk:/java/util/List.java")).toBe("java/util/List.java");
    expect(displayVirtualFilePath("external:/tmp/screenshot.png")).toBe("/tmp/screenshot.png");
    expect(displayVirtualFilePath("src/ui/FilesPane.tsx")).toBe("src/ui/FilesPane.tsx");
    expect(displayVirtualFilePath("jar:/path/to/demo-lib-1.0.0.jar!")).toBe(
      "jar:/path/to/demo-lib-1.0.0.jar!",
    );
  });
});

describe("buildFileTabLabels virtual dependency paths", () => {
  it("renders clean basenames for unique jar and jdk tabs", () => {
    const jarClass = "jar:/path/to/demo-lib-1.0.0.jar!com/example/dep/WidgetParam.class";
    const jdkList = "jdk:/java/util/List.java";
    const labels = buildFileTabLabels([jarClass, jdkList, "src/App.tsx", "external:/tmp/shot.png"]);

    expect(labels.get(jarClass)).toEqual({ label: "WidgetParam.class" });
    expect(labels.get(jdkList)).toEqual({ label: "List.java" });
    expect(labels.get("src/App.tsx")).toEqual({ label: "App.tsx" });
    expect(labels.get("external:/tmp/shot.png")).toEqual({ label: "shot.png" });
  });

  it("disambiguates colliding workspace and jar tabs by parent segments or jarName", () => {
    // Different packages -> shortest distinguishing parent segment
    const wsPath = "src/main/java/com/example/app/WidgetParam.java";
    const jarPath = "jar:/path/to/demo-lib-1.0.0-sources.jar!com/example/dep/WidgetParam.java";
    const diffPkg = buildFileTabLabels([wsPath, jarPath]);
    expect(diffPkg.get(wsPath)).toEqual({ label: "WidgetParam.java", secondaryLabel: "app" });
    expect(diffPkg.get(jarPath)).toEqual({ label: "WidgetParam.java", secondaryLabel: "dep" });

    // Two jars with identical entry path -> fall back to jarName
    const jarV1 = "jar:/path/to/demo-lib-1.0.0.jar!com/example/dep/WidgetParam.java";
    const jarV2 = "jar:/path/to/demo-lib-2.0.0.jar!com/example/dep/WidgetParam.java";
    const sameEntry = buildFileTabLabels([jarV1, jarV2]);
    expect(sameEntry.get(jarV1)).toEqual({
      label: "WidgetParam.java",
      secondaryLabel: "demo-lib-1.0.0.jar",
    });
    expect(sameEntry.get(jarV2)).toEqual({
      label: "WidgetParam.java",
      secondaryLabel: "demo-lib-2.0.0.jar",
    });

    // Workspace file sharing the full jar package suffix -> jar falls back to jarName
    const wsSamePkg = "src/main/java/com/example/dep/WidgetParam.java";
    const sameSuffix = buildFileTabLabels([wsSamePkg, jarPath]);
    expect(sameSuffix.get(wsSamePkg)).toEqual({
      label: "WidgetParam.java",
      secondaryLabel: "java/com/example/dep",
    });
    expect(sameSuffix.get(jarPath)).toEqual({
      label: "WidgetParam.java",
      secondaryLabel: "demo-lib-1.0.0-sources.jar",
    });
  });
});
