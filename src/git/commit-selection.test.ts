import { describe, expect, it } from "vitest";
import { commitFileKey, retainCommitFiles, toggleCommitFiles } from "./commit-selection";

const a = { path: "src/a.ts" };
const b = { path: "src/b.ts" };
const c = { path: "new.ts" };
const repo = { relPath: ".", branch: "main", detached: false, staged: [a], unstaged: [b, c] };

describe("manual commit selection", () => {
  it("starts empty and never adds a new path during refresh", () => {
    const empty = retainCommitFiles(new Set(), [repo]);
    expect(empty.size).toBe(0);
    const selection = toggleCommitFiles(empty, repo, [a]);
    const updated = { ...repo, staged: [], unstaged: [a, b, c, { path: "later.ts" }] };
    expect([...retainCommitFiles(selection, [updated])]).toEqual([commitFileKey(repo, a.path)]);
  });

  it("selects only the visible group and clears a fully checked group", () => {
    let selected = toggleCommitFiles(new Set(), repo, [a, c]);
    selected = toggleCommitFiles(selected, repo, [a, b]);
    expect(selected.size).toBe(3);
    selected = toggleCommitFiles(selected, repo, [a, b]);
    expect([...selected]).toEqual([commitFileKey(repo, c.path)]);
    expect(toggleCommitFiles(selected, repo, [c]).size).toBe(0);
  });

  it("isolates identical paths by repository and drops removed or switched paths", () => {
    const left = { ...repo, relPath: "client" };
    const right = { ...repo, relPath: "server" };
    const checked = toggleCommitFiles(new Set(), left, [a, b]);
    expect(checked.has(commitFileKey(right, a.path))).toBe(false);
    const remaining = retainCommitFiles(checked, [{ ...left, staged: [] }, right]);
    expect([...retainCommitFiles(remaining, [left, right])]).toEqual([commitFileKey(left, b.path)]);
    expect(retainCommitFiles(remaining, [{ ...left, branch: "feature" }, right]).size).toBe(0);
  });
});
