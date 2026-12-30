import { describe, expect, it } from "vitest";
import { extractAcpPermissionPreview, formatAcpOptionLabel } from "./PermissionDock";

describe("formatAcpOptionLabel", () => {
  it("localizes bare generic ACP permission labels", () => {
    const options = [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "always", name: "Always allow", kind: "allow_always" },
      { optionId: "reject", name: "Deny", kind: "reject_once" },
      { optionId: "never", name: "Always reject", kind: "reject_always" },
    ];
    expect(formatAcpOptionLabel(options[0], options)).toBe("允许");
    expect(formatAcpOptionLabel(options[1], options)).toBe("始终允许");
    expect(formatAcpOptionLabel(options[2], options)).toBe("拒绝");
    expect(formatAcpOptionLabel(options[3], options)).toBe("始终拒绝");
  });

  it("preserves distinct option scopes when multiple options share a kind or specify persistence", () => {
    const options = [
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: "allow-session", name: "Allow for this session", kind: "allow_always" },
      {
        optionId: "allow-persist",
        name: "Always allow commands starting with 'git status' (settings.json)",
        kind: "allow_always",
      },
      { optionId: "reject-once", name: "Reject", kind: "reject_once" },
    ];
    expect(formatAcpOptionLabel(options[0], options)).toBe("允许");
    expect(formatAcpOptionLabel(options[1], options)).toBe("本会话始终允许");
    expect(formatAcpOptionLabel(options[2], options)).toBe(
      "Always allow commands starting with 'git status' (settings.json)",
    );
    expect(formatAcpOptionLabel(options[3], options)).toBe("拒绝");
  });

  it("keeps specific single allow_always rule text instead of collapsing it to a generic label", () => {
    const options = [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "persist", name: "Always allow for example.com (Persist)", kind: "allow_always" },
    ];
    expect(formatAcpOptionLabel(options[1], options)).toBe(
      "Always allow for example.com (Persist)",
    );
    expect(formatAcpOptionLabel(options[1], options, true)).toBe("本会话始终允许");
  });
});

describe("extractAcpPermissionPreview", () => {
  it("extracts target URLs for WebFetch and browser MCP execute_url requests", () => {
    expect(
      extractAcpPermissionPreview({
        toolName: "WebFetch",
        description: "Fetch documentation page",
        input: { url: "https://example.com/docs" },
      }),
    ).toEqual({ kind: "urls", urls: ["https://example.com/docs"] });

    expect(
      extractAcpPermissionPreview({
        toolName: "mcp_playwright_navigate",
        description: "Navigate tab",
        input: {
          target_url: "https://example.com/login",
          urls: ["https://example.com/login", "https://api.example.com/v1"],
        },
      }),
    ).toEqual({
      kind: "urls",
      urls: ["https://example.com/login", "https://api.example.com/v1"],
    });
  });

  it("shows Read/Grep targets when distinct from description and formats structured MCP input", () => {
    expect(
      extractAcpPermissionPreview({
        toolName: "Read",
        description: "Read configuration",
        input: { file_path: "/path/to/workspace/config.json" },
      }),
    ).toEqual({ kind: "code", text: "/path/to/workspace/config.json" });

    expect(
      extractAcpPermissionPreview({
        toolName: "Read",
        description: "/path/to/workspace/config.json",
        input: { file_path: "/path/to/workspace/config.json" },
      }),
    ).toBeNull();

    expect(
      extractAcpPermissionPreview({
        toolName: "mcp_browser_click",
        description: "Click submit button",
        input: { title: "Click submit button", selector: "button[type='submit']" },
      }),
    ).toEqual({
      kind: "json",
      text: JSON.stringify({ selector: "button[type='submit']" }, null, 2),
    });
  });
});
