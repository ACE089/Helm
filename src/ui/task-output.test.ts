import { expect, it } from "vitest";
import { shellOutputFile } from "../chat/shell-tasks";
import type { Item } from "../chat/types";
import { cleanTerminalText } from "./task-output";

it("shows the final state of terminal output", () => {
  expect(cleanTerminalText("\u001b[32mok\u001b[0m\r\n10%\r50%\rdone\n\n")).toBe("ok\ndone");
  expect(cleanTerminalText("\u001b]0;title\u0007a\n  b")).toBe("a\n  b");
});

it("finds the log named by the call that started the command", () => {
  const items: Item[] = [{ kind: "assistant", id: "a", messageId: "a", streamed: false, blocks: [{ kind: "tool", id: "call", name: "Bash", input: {}, inputJson: "",
    status: "done", childCount: 0, result: { isError: false, text: "Command running in background with ID: b1. Output is being written to: /tmp/claude-1/my app/s/tasks/b1.output. You will be notified." } }] }];
  const task = { id: "b1", toolUseId: "call", startedAt: 1, backgrounded: true };
  expect(shellOutputFile(items, task)).toBe("/tmp/claude-1/my app/s/tasks/b1.output");
  expect(shellOutputFile(items, { ...task, outputFile: "/x/b1.output" })).toBe("/x/b1.output");
  expect(shellOutputFile(items, { ...task, toolUseId: "other" })).toBeUndefined();
});
