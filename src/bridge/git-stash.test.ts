import { describe, expect, it } from "vitest";
import { createMockBridge } from "./mock";

const cwd = "/path/to/workspace";

describe("Git stash in the browser preview", () => {
  it.each(["git-single", "default"])("restores the selected repository in %s", async scenario => {
    const bridge = createMockBridge(scenario);
    const snapshot = () => bridge.gitWorkspaceSnapshot(cwd);
    const initial = await snapshot();
    const repo = initial.repos.find(r => r.unstaged.some(f => f.status === "untracked"))!;
    const rel = repo.relPath;
    expect(rel === ".").toBe(scenario === "git-single");
    const current = async () => (await snapshot()).repos.find(r => r.relPath === rel)!;
    const push = async (includeUntracked: boolean) => {
      const state = await current();
      const paths = [...state.staged, ...state.unstaged]
        .filter(f => includeUntracked || f.status !== "untracked").map(f => f.path);
      return bridge.gitStash(cwd, rel, {
        kind: "push", stamp: state.indexStamp!, includeUntracked, message: "save draft", paths,
      });
    };
    expect((await push(false)).ok).toBe(true);
    expect((await current()).unstaged).toEqual(repo.unstaged.filter(f => f.status === "untracked"));
    expect((await push(false)).ok).toBe(false);
    expect((await push(true)).ok).toBe(true);
    const clean = await current();
    expect(clean.totalChanged).toBe(0);
    expect(clean.stashCount).toBe(2);
    const saved = await bridge.gitStashList(cwd, rel);
    expect(saved.map(s => s.index)).toEqual([0, 1]);
    expect(saved[1].subject).toContain("save draft");
    const pop = async (index: number, oid: string, keep = false, stamp?: string) =>
      bridge.gitStash(cwd, rel, { kind: "pop", index, oid, keep, stamp: stamp ?? (await current()).indexStamp! });
    expect((await pop(0, saved[1].oid)).ok).toBe(false);
    expect((await pop(1, saved[1].oid)).ok).toBe(true);
    expect((await pop(0, saved[0].oid, true, clean.indexStamp)).ok).toBe(false);
    expect((await pop(0, saved[0].oid, true)).ok).toBe(true);
    expect((await pop(0, saved[0].oid)).ok).toBe(false);
    const restored = await current();
    expect(restored.stashCount).toBe(1);
    expect(restored.staged).toEqual(repo.staged);
    expect(restored.unstaged).toHaveLength(repo.unstaged.length);
    expect(restored.unstaged).toEqual(expect.arrayContaining(repo.unstaged));
    const others = initial.repos.filter(r => r.relPath !== rel);
    expect((await snapshot()).repos.filter(r => r.relPath !== rel)).toEqual(others);
    expect(await bridge.gitStashList("/path/to/another-workspace", rel)).toEqual([]);
    // Drop the kept stash by verified (index, oid) and reject mismatched oid.
    const [kept] = await bridge.gitStashList(cwd, rel);
    expect((await bridge.gitStash(cwd, rel, { kind: "drop", index: kept.index, oid: "wrong-oid" })).ok).toBe(false);
    expect((await bridge.gitStash(cwd, rel, { kind: "drop", index: kept.index, oid: kept.oid })).ok).toBe(true);
    expect(await bridge.gitStashList(cwd, rel)).toEqual([]);
    expect((await current()).stashCount).toBe(0);
    expect((await current()).staged).toEqual(restored.staged);
    expect((await current()).unstaged).toEqual(restored.unstaged);
  });
});
