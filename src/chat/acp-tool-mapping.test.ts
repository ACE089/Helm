import { describe, expect, it } from "vitest";
import { mapAcpToolCall } from "./acp-tool-mapping";
import type { Block } from "./types";

const write = { sessionUpdate: "tool_call", toolCallId: "call_1", name: "write_file", status: "in_progress", kind: "edit", title: "File hello.txt", locations: [{ path: "/tmp/p/hello.txt" }], rawInput: { Content: "hi", Overwrite: true, Path: "/tmp/p/hello.txt" } };
const run = { sessionUpdate: "tool_call", toolCallId: "call_2", name: "run_command", status: "in_progress", kind: "execute", title: "cat hello.txt", rawInput: { CommandLine: "cat hello.txt", WaitMsBeforeAsync: 5000, toolSummary: "Read hello.txt contents" } };

describe("ACP tool mapping", () => {
  it("maps real write calls and partial updates", () => {
    const mapped = mapAcpToolCall(write);
    expect(mapped).toMatchObject({ name: "Write", input: { file_path: "/tmp/p/hello.txt", content: "hi" }, status: "running" });
    const previous: Extract<Block, { kind: "tool" }> = { kind: "tool", id: "call_1", ...mapped, inputJson: "{}", childCount: 0 };
    expect(mapAcpToolCall({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed", kind: "edit", title: "File hello.txt", locations: [{ path: "/tmp/p/hello.txt" }], rawInput: { Content: "hi", Overwrite: true, Path: "/tmp/p/hello.txt" }, rawOutput: {}, content: [{ type: "diff", path: "/tmp/p/hello.txt", newText: "hi" }] }, previous)).toMatchObject({ name: "Write", input: { file_path: "/tmp/p/hello.txt", content: "hi" }, status: "done" });
  });

  it("maps real commands and removes the execution header", () => {
    expect(mapAcpToolCall(run)).toMatchObject({ name: "Bash", input: { command: "cat hello.txt", description: "Read hello.txt contents" }, status: "running" });
    const output = "Created At: 2026-12-08T16:29:59+08:00\nCompleted At: 2026-12-08T16:29:59+08:00\nCommand exited with code 0.\n\nCommand output:\nhi";
    expect(mapAcpToolCall({ ...run, sessionUpdate: "tool_call_update", status: "completed", rawOutput: { output, exit_code: 0 }, content: [{ type: "content", content: { type: "text", text: output } }] })).toMatchObject({ result: { text: "hi", isError: false }, status: "done" });
    expect(mapAcpToolCall({ sessionUpdate: "tool_call", toolCallId: "call_3", name: "run_command", status: "failed", kind: "execute", title: "ls -la", rawInput: { CommandLine: "ls -la" }, rawOutput: "permission check failed for command \"ls -la\": user denied permission to run command:\nls -la" })).toMatchObject({ name: "Bash", status: "denied" });
  });

  it("maps edit, read, search, fetch and other kinds", () => {
    expect(mapAcpToolCall({ kind: "edit", content: [{ type: "diff", path: "a", oldText: "x", newText: "y" }] })).toMatchObject({ name: "Edit", input: { file_path: "a", old_string: "x", new_string: "y" } });
    expect(mapAcpToolCall({ kind: "read", locations: [{ path: "a" }] })).toMatchObject({ name: "Read", input: { file_path: "a" } });
    expect(mapAcpToolCall({ kind: "search", rawInput: { Query: "q" } })).toMatchObject({ name: "Grep", input: { pattern: "q" } });
    expect(mapAcpToolCall({ kind: "fetch", rawInput: { Url: "u" } })).toMatchObject({ name: "WebFetch", input: { url: "u" } });
    expect(mapAcpToolCall({ kind: "fetch", rawInput: { target_url: "https://example.com/page" } })).toMatchObject({ name: "WebFetch", input: { url: "https://example.com/page" } });
    expect(mapAcpToolCall({ kind: "other", name: "custom", title: "t", rawInput: { x: 1 } })).toMatchObject({ name: "custom", input: { title: "t", x: 1 } });
  });
});
