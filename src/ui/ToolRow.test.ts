import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { mapAcpToolCall } from "../chat/acp-tool-mapping";
import { ToolRow } from "./ToolRow";

function render(rawInput: Record<string, unknown>) {
  const tool = {
    kind: "tool" as const, id: "edit", inputJson: "{}", childCount: 0,
    ...mapAcpToolCall({ kind: "edit", status: "completed", rawInput }),
  };
  return renderToStaticMarkup(createElement(ToolRow, { tool, tabId: "worker" })).replace(/<[^>]*>/g, "");
}

it("counts all files and hunks in a subagent patch without counting diff headers", () => {
  const text = render({ path: "a.ts", fileChanges: [
    { path: "a.ts", kind: { type: "update" }, diff: "--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n@@ -8 +8 @@\n-other\n+line" },
    { path: "b.ts", kind: { type: "add" }, diff: "one\ntwo\n" },
    { path: "c.ts", kind: { type: "delete" }, diff: "three\n" },
  ] });
  expect(text).toContain("3 个文件");
  expect(text).toContain("+4 −3");
});

it("does not report zero counts when an edit has no patch", () => {
  expect(render({ path: "a.ts" })).not.toContain("+0");
});

it("applies min-w-0 on root wrapper to prevent horizontal overflow in flex containers", () => {
  const tool = {
    kind: "tool" as const,
    id: "bash-1",
    name: "Bash",
    input: { command: "echo hello" },
    inputJson: '{"command":"echo hello"}',
    status: "done" as const,
    childCount: 0,
    result: { text: "ok", isError: false },
  };
  const html = renderToStaticMarkup(createElement(ToolRow, { tool, tabId: "worker" }));
  expect(html.startsWith('<div class="min-w-0">')).toBe(true);
});
