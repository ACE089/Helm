import { describe, expect, it } from "vitest";
import type { FileChange } from "../bridge/types";
import { fileTag, toRows } from "./diff-rows";

const change: FileChange = {
  path: "~/.claude/settings.json",
  created: false,
  removed: false,
  lines: [
    { op: "+", text: '"env": {' },
    { op: "+", text: '"ANTHROPIC_MODEL": "deepseek-chat"' },
    { op: "-", text: '"oldKey": true' },
    { op: "~", text: '"model": "deepseek-chat"', was: '"model": "opus"' },
  ],
};

describe("toRows apply", () => {
  it("maps + to add, - to del, ~ to del+add", () => {
    expect(toRows(change, "apply")).toEqual([
      { kind: "add", sign: "+", text: '"env": {' },
      { kind: "add", sign: "+", text: '"ANTHROPIC_MODEL": "deepseek-chat"' },
      { kind: "del", sign: "−", text: '"oldKey": true' },
      { kind: "del", sign: "−", text: '"model": "opus"' },
      { kind: "add", sign: "+", text: '"model": "deepseek-chat"' },
    ]);
  });
});

describe("toRows restore", () => {
  it("maps + to del, - to add, ~ to back with current title", () => {
    expect(toRows(change, "restore")).toEqual([
      { kind: "del", sign: "−", text: '"env": {' },
      { kind: "del", sign: "−", text: '"ANTHROPIC_MODEL": "deepseek-chat"' },
      { kind: "add", sign: "+", text: '"oldKey": true' },
      { kind: "back", sign: "↺", text: '"model": "opus"', title: '当前："model": "deepseek-chat"' },
    ]);
  });
});

describe("fileTag", () => {
  it("created/removed follow direction", () => {
    const created: FileChange = { ...change, created: true };
    expect(fileTag(created, "apply")).toBe("新建");
    expect(fileTag(created, "restore")).toBe("删除");
    const removed: FileChange = { ...change, removed: true };
    expect(fileTag(removed, "apply")).toBe("删除");
    expect(fileTag(removed, "restore")).toBe("新建");
    expect(fileTag(change, "apply")).toBeNull();
  });
});
