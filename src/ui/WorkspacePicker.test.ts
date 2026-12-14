import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  WorkspacePicker,
  collectKnownProjects,
  formatWorkspacePath,
  projectFolderName,
} from "./WorkspacePicker";

describe("WorkspacePicker helpers", () => {
  it("deduplicates known projects in priority order (recent -> managed -> sessions -> selected)", () => {
    const result = collectKnownProjects(
      ["/Users/demo/workspace", "/Users/demo/app"],
      ["/Users/demo/app", "/Users/demo/managed"],
      ["/Users/demo/workspace", "/Users/demo/notes", ""],
      "/Users/demo/custom",
    );

    expect(result).toEqual([
      "/Users/demo/workspace",
      "/Users/demo/app",
      "/Users/demo/managed",
      "/Users/demo/notes",
      "/Users/demo/custom",
    ]);
  });

  it("extracts folder basenames cleanly", () => {
    expect(projectFolderName("/Users/demo/workspace")).toBe("workspace");
    expect(projectFolderName("/Users/demo/workspace/")).toBe("workspace");
    expect(projectFolderName("/")).toBe("/");
  });

  it("shortens macOS home directory prefixes", () => {
    expect(formatWorkspacePath("/Users/alice/Desktop/workspace")).toBe("~/Desktop/workspace");
    expect(formatWorkspacePath("/Users/alice")).toBe("~");
    expect(formatWorkspacePath("/tmp/project")).toBe("/tmp/project");
  });
});

describe("WorkspacePicker trigger rendering", () => {
  it("renders a borderless transparent-at-rest trigger with the selected folder name", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspacePicker, {
        selectedCwd: "/Users/demo/workspace",
        projects: ["/Users/demo/workspace", "/Users/demo/app"],
        onSelect: () => undefined,
        onPickOther: () => undefined,
      }),
    );

    expect(html).toContain("workspace");
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("border-line");
    expect(html).not.toContain("bg-surface-2");
  });

  it("renders the placeholder prompt when no workspace is selected", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspacePicker, {
        selectedCwd: null,
        projects: [],
        onSelect: () => undefined,
        onPickOther: () => undefined,
      }),
    );

    expect(html).toContain("选择工作区");
    expect(html).not.toContain("border-line");
    expect(html).not.toContain("bg-surface-2");
  });
});
