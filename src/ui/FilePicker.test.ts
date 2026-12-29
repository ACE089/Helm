import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { createMockBridge } from "../bridge/mock";
import type { ExternalDependencyEntry, WorkspaceFileEntry } from "../bridge/types";

vi.mock("../bridge", async () => {
  const { createMockBridge: makeMock } = await import("../bridge/mock");
  return { bridge: makeMock("default") };
});

import {
  FilePicker,
  formatExternalEntryFooter,
  formatExternalEntryLocation,
  parseQuickOpenQuery,
  quickOpenKey,
  selectedQuickOpenIndex,
  startPickerSearch,
  type QuickOpenItem,
  shouldIncludeHiddenForQuery,
} from "./FilePicker";
import { FileTypeBadge } from "./FileTypeBadge";

describe("FilePicker query helpers", () => {
  it("parses optional :line and :line-endLine suffixes", () => {
    expect(parseQuickOpenQuery("src/App.tsx:42")).toEqual({
      query: "src/App.tsx",
      line: 42,
      endLine: undefined,
    });
    expect(parseQuickOpenQuery("WidgetParam.java:10-25")).toEqual({
      query: "WidgetParam.java",
      line: 10,
      endLine: 25,
    });
    expect(parseQuickOpenQuery("TaskPayloadDTO:12:4")).toEqual({
      query: "TaskPayloadDTO",
      line: 12,
      column: 4,
      endLine: undefined,
    });
    expect(parseQuickOpenQuery("com.example.domain.TaskPayloadDTO")).toEqual({
      query: "com.example.domain.TaskPayloadDTO",
    });
    expect(parseQuickOpenQuery("   ")).toEqual({ query: "" });
  });

  it("keeps the keyboard target when workspace results arrive after dependencies", () => {
    const beta: QuickOpenItem = { kind: "external", entry: {
      path: "jar:/lib/demo.jar!Beta.class", displayPath: "Beta.class",
      name: "Beta.class", origin: "demo", ecosystem: "jvm", isDecompiled: true,
    } };
    const alpha: QuickOpenItem = { kind: "workspace", entry: {
      path: "src/Alpha.java", name: "Alpha.java", size: 0, isDir: false, isHidden: false,
    } };
    const key = quickOpenKey(beta);
    expect(selectedQuickOpenIndex([beta], key)).toBe(0);
    expect(selectedQuickOpenIndex([alpha, beta], key)).toBe(1);
    expect(selectedQuickOpenIndex([alpha, beta], null)).toBe(0);
    expect(selectedQuickOpenIndex([alpha], key)).toBe(0);
  });

  it("cancels in-flight work and ignores results even if cancellation arrives late", async () => {
    const { bridge } = await import("../bridge");
    const cancel = vi.spyOn(bridge, "cancelFileSearch");
    const show = vi.fn();
    let finish!: (rows: string[]) => void;
    const search = vi.fn((_id: string) => new Promise<string[]>(resolve => { finish = resolve; }));
    vi.useFakeTimers();
    try {
      startPickerSearch(100, search, show, show)();
      await vi.advanceTimersByTimeAsync(110);
      expect(search).not.toHaveBeenCalled();
      const stop = startPickerSearch(100, search, show, show);
      await vi.advanceTimersByTimeAsync(110);
      stop();
      expect(cancel).toHaveBeenCalledExactlyOnceWith(search.mock.calls[0][0]);
      finish(["stale"]);
      await Promise.resolve();
      expect(show).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      cancel.mockRestore();
    }
  });

  it("includes hidden workspace files only when query targets dotfiles", () => {
    expect(shouldIncludeHiddenForQuery(".env")).toBe(true);
    expect(shouldIncludeHiddenForQuery("config/.gitignore")).toBe(true);
    expect(shouldIncludeHiddenForQuery("TaskPayloadDTO")).toBe(false);
  });

  it("formats JVM external packages with dots and non-JVM paths with slashes", () => {
    const jvmEntry: ExternalDependencyEntry = {
      name: "TaskPayloadDTO.class",
      path: "jar:/repo/demo-domain-1.0-SNAPSHOT.jar!com/example/domain/model/TaskPayloadDTO.class",
      displayPath: "com/example/domain/model/TaskPayloadDTO.class",
      origin: "com.example:demo-domain:1.0-SNAPSHOT",
      ecosystem: "jvm",
      isDecompiled: true,
    };
    expect(formatExternalEntryLocation(jvmEntry)).toBe("com.example.domain.model");
    expect(formatExternalEntryFooter(jvmEntry)).toBe(
      "com.example:demo-domain:1.0-SNAPSHOT · com/example/domain/model/TaskPayloadDTO.class",
    );

    const rustEntry: ExternalDependencyEntry = {
      name: "mod.rs",
      path: "external:/Users/demo/.cargo/registry/src/idx/serde-1.0.229/src/de/mod.rs",
      displayPath: "serde/de/mod.rs",
      origin: "serde 1.0.229",
      ecosystem: "rust",
      isDecompiled: false,
    };
    expect(formatExternalEntryLocation(rustEntry)).toBe("serde/de");
    expect(formatExternalEntryFooter(rustEntry)).toBe("serde 1.0.229 · serde/de/mod.rs");
  });
});

describe("FilePicker rendering", () => {
  it("renders 文件 and 文本 tabs plus external scope control in Cmd+O mode", () => {
    const html = renderToStaticMarkup(
      createElement(FilePicker, {
        cwd: "/Users/demo/app",
        tabId: "tab-1",
        onClose: () => undefined,
      }),
    );

    expect(html).toContain('role="tablist"');
    expect(html).toContain("文件");
    expect(html).toContain("文本");
    expect(html).toContain("所有位置");
    expect(html).toContain("按文件名、路径或外部类名搜索");
  });

  it("preserves the clean disambiguation list when choices prop is passed", () => {
    const choices: WorkspaceFileEntry[] = [
      { name: "Service.java", path: "module-a/Service.java", isDir: false, size: 120, isHidden: false },
      { name: "Service.java", path: "module-b/Service.java", isDir: false, size: 140, isHidden: false },
    ];
    const html = renderToStaticMarkup(
      createElement(FilePicker, {
        cwd: "/Users/demo/app",
        tabId: "tab-1",
        choices,
        onChoose: () => undefined,
        onClose: () => undefined,
      }),
    );

    expect(html).not.toContain('role="tablist"');
    expect(html).toContain("找到多个匹配的文件，请选择");
    expect(html).toContain("module-a");
    expect(html).toContain("module-b");
  });

  it("renders a dedicated class badge for .class files", () => {
    const html = renderToStaticMarkup(createElement(FileTypeBadge, { fileName: "TaskPayloadDTO.class" }));
    expect(html).toContain("#3b82f6");
    expect(html).toContain(">C<");
  });
});

describe("mock bridge external and text search", () => {
  it("searches external dependencies and reads returned JAR entries", async () => {
    const mock = createMockBridge("default");
    const hits = await mock.searchExternalDependencies!("/Users/demo/app", "TaskPayloadDTO");
    expect(hits.length).toBe(1);
    expect(hits[0].name).toBe("TaskPayloadDTO.class");
    expect(hits[0].isDecompiled).toBe(true);
    expect(hits[0].origin).toContain("demo-domain");

    const file = await mock.readWorkspaceFile("/Users/demo/app", hits[0].path);
    expect(file.isDecompiled).toBe(true);
    expect(file.content).toContain("class TaskPayloadDTO");
  });

  it("searches workspace text with caseSensitive and wholeWord flags", async () => {
    const mock = createMockBridge("default");
    const all = await mock.searchWorkspaceText!("/Users/demo/app", "export", {
      caseSensitive: false,
      wholeWord: true,
    });
    expect(all.matches.length).toBeGreaterThan(0);
    for (const match of all.matches) {
      const hit = match.lineText.slice(match.matchStart, match.matchEnd);
      expect(hit.toLowerCase()).toBe("export");
    }

    const upperOnly = await mock.searchWorkspaceText!("/Users/demo/app", "EXPORT", {
      caseSensitive: true,
      wholeWord: true,
    });
    expect(upperOnly.matches).toEqual([]);
  });
});
